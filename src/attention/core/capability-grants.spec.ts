import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CAPABILITY_CATALOG, M10_ASSESS_CAPABILITY, M10_SELF_GATHER_CAPABILITY, M10_SOURCE_RETURN_CAPABILITY,
  PRESET_DEFAULT_GRANTED_BY, capabilityContextSummary, capabilityDefinition, defaultCapabilityGrantsForPreset,
  frameCapabilityView, normalizeCapabilityGrants, resolveCapabilityGrant,
} from './capability-grants.js';
import { frameTemplate, generalFrameSeed } from '../application/bootstrap.js';
import { parseFrameContent } from '../application/frame.js';
import type { Frame } from './types.js';

function frame(raw: Record<string, unknown> = {}, grants?: Frame['capabilityGrants']): Frame {
  return {
    domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: ['never-match'], notManaged: [],
    windows: [{ id: 'w', start: '00:00', end: '23:59', depth: 'deep', days: ['all'] }],
    budget: { deepPerDay: 1, glancePerDay: 1, interruptionsPerHour: 1 }, priorityRules: [], raw, autonomy: { level: 2 },
    ...(grants !== undefined ? { capabilityGrants: grants } : {}),
  };
}

test('capability catalog registers M10 baseline units and the granted source-return action', () => {
  const ids = CAPABILITY_CATALOG.map(def => def.id);
  for (const id of [M10_ASSESS_CAPABILITY, M10_SELF_GATHER_CAPABILITY, M10_SOURCE_RETURN_CAPABILITY]) assert.ok(ids.includes(id), id);
  const assess = capabilityDefinition(M10_ASSESS_CAPABILITY)!;
  const gather = capabilityDefinition(M10_SELF_GATHER_CAPABILITY)!;
  const sourceReturn = capabilityDefinition(M10_SOURCE_RETURN_CAPABILITY)!;
  assert.equal(assess.class, 'A');
  assert.equal(assess.requiresGrant, false, 'M10 assessment is a baseline, not a Frame permission switch');
  assert.equal(gather.class, 'A');
  assert.equal(gather.requiresGrant, false, 'M10 self-gather is a baseline, not a Frame permission switch');
  assert.equal(sourceReturn.class, 'C');
  assert.equal(sourceReturn.requiresGrant, true, 'automatic source return is an external action that needs a grant');
  assert.equal(sourceReturn.implemented, true);
  assert.match(sourceReturn.summary, /deny\/reject only/);
  assert.match(sourceReturn.evidenceGate ?? '', /never allow\/execute/);
  assert.ok((sourceReturn.channelAffordances ?? []).some(x => x.includes('PermissionRequest')));
  assert.ok((sourceReturn.channelAffordances ?? []).some(x => x.includes('m10Feedback')));
  assert.equal(capabilityDefinition('m10.unknown'), undefined);
});

test('normalizeCapabilityGrants accepts traceable grants and rejects illegal shapes fail-closed', () => {
  assert.deepEqual(normalizeCapabilityGrants([]), []);
  assert.deepEqual(
    normalizeCapabilityGrants([{ id: ' m10.source_return ', grantedBy: ' owner ', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: [' ev-1 ', 'ev-1', 'ev-2'] }]),
    [{ id: 'm10.source_return', grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['ev-1', 'ev-2'] }],
  );
  const invalid: unknown[] = [
    null, {}, 'm10.source_return', [null], [[]], ['m10.source_return'],
    [{ id: '' }], [{ id: '   ' }], [{ id: 1 }],
    [{ id: 'm10.source_return' }, { id: 'm10.source_return' }],
    [{ id: 'm10.source_return', grantedBy: 1 }],
    [{ id: 'm10.source_return', grantedBy: ' ' }],
    [{ id: 'm10.source_return', grantedAt: 5 }],
    [{ id: 'm10.source_return', grantedAt: '' }],
    [{ id: 'm10.source_return', evidenceRefs: 'ev' }],
    [{ id: 'm10.source_return', evidenceRefs: [1] }],
    [{ id: 'm10.source_return', evidenceRefs: [' '] }],
  ];
  for (const raw of invalid) assert.equal(normalizeCapabilityGrants(raw), undefined, JSON.stringify(raw));
});

test('legacy general Frames keep the default source-return grant; new general templates carry it explicitly', () => {
  const legacyRaw = frameTemplate(generalFrameSeed()).replace(/capabilityGrants:\n  - .*\n/, '');
  const legacy = parseFrameContent(legacyRaw);
  assert.equal(legacy.raw.preset, 'general');
  assert.equal(legacy.capabilityGrants, undefined, 'legacy general Frame has no explicit field');
  const legacyAvailability = resolveCapabilityGrant(legacy, M10_SOURCE_RETURN_CAPABILITY);
  assert.equal(legacyAvailability.granted, true, 'legacy general behavior is preserved');
  assert.equal(legacyAvailability.source, 'preset_default');
  assert.equal(legacyAvailability.reason, 'preset_default');
  assert.deepEqual(legacyAvailability.grant, { id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: PRESET_DEFAULT_GRANTED_BY });

  const fresh = parseFrameContent(frameTemplate(generalFrameSeed()));
  assert.deepEqual(fresh.capabilityGrants, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: PRESET_DEFAULT_GRANTED_BY }]);
  const freshAvailability = resolveCapabilityGrant(fresh, M10_SOURCE_RETURN_CAPABILITY);
  assert.equal(freshAvailability.granted, true);
  assert.equal(freshAvailability.source, 'preset_default');
  assert.equal(freshAvailability.reason, 'preset_default');
});

test('work Frames default to no grant and only an explicit grant enables m10.source_return', () => {
  const work = frame({ preset: 'work', policies: ['P-ATTN-02'] });
  const denied = resolveCapabilityGrant(work, M10_SOURCE_RETURN_CAPABILITY);
  assert.equal(denied.known, true);
  assert.equal(denied.requiresGrant, true);
  assert.equal(denied.granted, false);
  assert.equal(denied.source, 'none');
  assert.equal(denied.reason, 'no_grant');
  for (const baseline of [M10_ASSESS_CAPABILITY, M10_SELF_GATHER_CAPABILITY]) {
    const availability = resolveCapabilityGrant(work, baseline);
    assert.equal(availability.granted, true, baseline + ' applies to every Frame');
    assert.equal(availability.source, 'baseline');
    assert.equal(availability.reason, 'baseline');
  }

  const grantedWork = frame({ preset: 'work' }, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['owner-ok'] }]);
  const allowed = resolveCapabilityGrant(grantedWork, M10_SOURCE_RETURN_CAPABILITY);
  assert.equal(allowed.granted, true);
  assert.equal(allowed.source, 'frame');
  assert.equal(allowed.reason, 'granted');
  assert.deepEqual(allowed.grant, { id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: 'owner', grantedAt: '2027-01-01T00:00:00Z', evidenceRefs: ['owner-ok'] });

  // An explicit list is authoritative: [] or a list without the id revokes the legacy preset default.
  for (const grants of [[], [{ id: M10_ASSESS_CAPABILITY }]] as Frame['capabilityGrants'][]) {
    const revoked = resolveCapabilityGrant(frame({ preset: 'general' }, grants), M10_SOURCE_RETURN_CAPABILITY);
    assert.equal(revoked.granted, false, JSON.stringify(grants));
    assert.equal(revoked.reason, 'no_grant');
  }
});

test('preset provenance requires an actual matching general default; a spoofed grantedBy stays an explicit Frame grant', () => {
  const workNoPreset = frame({}, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: PRESET_DEFAULT_GRANTED_BY }]);
  for (const target of [workNoPreset, frame({ preset: 'work' }, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: PRESET_DEFAULT_GRANTED_BY }])]) {
    const availability = resolveCapabilityGrant(target, M10_SOURCE_RETURN_CAPABILITY);
    assert.equal(availability.granted, true, 'the explicit grant still authorizes; only provenance is explicit');
    assert.equal(availability.source, 'frame');
    assert.equal(availability.reason, 'granted');
    assert.equal(availability.grant?.grantedBy, PRESET_DEFAULT_GRANTED_BY, 'grantedBy text is kept for audit only');
  }
  const modifiedGeneral = frame({ preset: 'general' }, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: PRESET_DEFAULT_GRANTED_BY, evidenceRefs: ['owner-note'] }]);
  const modified = resolveCapabilityGrant(modifiedGeneral, M10_SOURCE_RETURN_CAPABILITY);
  assert.equal(modified.granted, true);
  assert.equal(modified.source, 'frame', 'a modified grant is an explicit override, not the preset default');
  assert.equal(modified.reason, 'granted');
  const plainGeneralExplicit = frame({ preset: 'general' }, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: 'owner' }]);
  assert.equal(resolveCapabilityGrant(plainGeneralExplicit, M10_SOURCE_RETURN_CAPABILITY).source, 'frame');
  const freshGeneral = parseFrameContent(frameTemplate(generalFrameSeed()));
  const fresh = resolveCapabilityGrant(freshGeneral, M10_SOURCE_RETURN_CAPABILITY);
  assert.equal(fresh.granted, true);
  assert.equal(fresh.source, 'preset_default');
  assert.equal(fresh.reason, 'preset_default');
});

test('prototype-key preset values never throw and never grant m10.source_return', () => {
  for (const key of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    assert.deepEqual(defaultCapabilityGrantsForPreset(key), [], key);
    const parsed = parseFrameContent(frameTemplate({ goal: 'g', doneWhen: 'd', never: ['noise'], bootstrap: false, preset: key }));
    assert.equal(parsed.raw.preset, key);
    assert.equal(parsed.capabilityGrants, undefined);
    const availability = resolveCapabilityGrant(parsed, M10_SOURCE_RETURN_CAPABILITY);
    assert.equal(availability.granted, false, key);
    assert.equal(availability.source, 'none');
    assert.equal(availability.reason, 'no_grant');
    assert.equal(capabilityContextSummary(parsed), 'frame.capabilityGrants: m10.source_return=not_granted');
    assert.doesNotThrow(() => frameCapabilityView(parsed));
    assert.equal(frameCapabilityView(parsed).availability.find(x => x.id === M10_SOURCE_RETURN_CAPABILITY)?.granted, false);
  }
});

test('unknown capability ids never grant any known capability and unknown entries stay fail-closed', () => {
  const withUnknown = frame({}, [{ id: 'm10.source_return_v2', grantedBy: 'owner' }, { id: 'unknown.cap' }]);
  assert.equal(resolveCapabilityGrant(withUnknown, M10_SOURCE_RETURN_CAPABILITY).granted, false, 'unknown id cannot grant the known capability');
  const unknown = resolveCapabilityGrant(withUnknown, 'm10.source_return_v2');
  assert.equal(unknown.known, false);
  assert.equal(unknown.granted, false);
  assert.equal(unknown.reason, 'unknown_capability');
  const view = frameCapabilityView(withUnknown);
  assert.equal(view.explicitGrants.length, 2, 'unknown entries remain visible for audit');
  assert.equal(view.availability.find(x => x.id === M10_SOURCE_RETURN_CAPABILITY)?.granted, false);
  assert.equal(view.availability.find(x => x.id === M10_ASSESS_CAPABILITY)?.granted, true);
});

test('preset defaults, views and the compact A_hozo line expose grant state and provenance', () => {
  const defaults = defaultCapabilityGrantsForPreset('general');
  assert.deepEqual(defaults, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: PRESET_DEFAULT_GRANTED_BY }]);
  defaults[0].grantedBy = 'mutated';
  assert.equal(defaultCapabilityGrantsForPreset('general')[0].grantedBy, PRESET_DEFAULT_GRANTED_BY, 'defaults are returned as fresh copies');
  assert.deepEqual(defaultCapabilityGrantsForPreset('work'), []);
  assert.deepEqual(defaultCapabilityGrantsForPreset(undefined), []);

  const work = frame({ preset: 'work' });
  const deniedLine = capabilityContextSummary(work);
  assert.equal(deniedLine, 'frame.capabilityGrants: m10.source_return=not_granted');
  const granted = frame({ preset: 'work' }, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: 'owner' }]);
  assert.equal(capabilityContextSummary(granted), 'frame.capabilityGrants: m10.source_return=granted');
  const view = frameCapabilityView(granted);
  assert.deepEqual(view.catalog.map(x => x.id), CAPABILITY_CATALOG.map(x => x.id));
  assert.deepEqual(view.explicitGrants, [{ id: M10_SOURCE_RETURN_CAPABILITY, grantedBy: 'owner' }]);
  assert.equal(view.availability.find(x => x.id === M10_SOURCE_RETURN_CAPABILITY)?.granted, true);
});

test('frameTemplate writes an explicit empty capabilityGrants list for a general seed and revokes the preset default', () => {
  const text = frameTemplate({ goal: 'g', doneWhen: 'd', never: ['noise'], bootstrap: false, preset: 'general', capabilityGrants: [] });
  assert.match(text, /capabilityGrants: \[\]/);
  const parsed = parseFrameContent(text);
  assert.equal(parsed.raw.preset, 'general');
  assert.deepEqual(parsed.capabilityGrants, [], 'explicit seed [] must be written and parsed as an explicit revoke');
  const availability = resolveCapabilityGrant(parsed, M10_SOURCE_RETURN_CAPABILITY);
  assert.equal(availability.granted, false);
  assert.equal(availability.source, 'none');
  assert.equal(availability.reason, 'no_grant');
});
