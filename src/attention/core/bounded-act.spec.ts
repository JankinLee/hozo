import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findBoundedActGrant, hasUsableBoundedActGrant } from './bounded-act.js';
import { normalizeAutonomy } from './autonomy.js';
import type { AutonomyActionGrant, Frame } from './types.js';

const base: Frame = { domain: 'work', version: 1, status: 'active', todo: [], goal: [], inScope: [], outOfScope: [], never: [], notManaged: [], windows: [], priorityRules: [], raw: {} };
function withGrants(grants: AutonomyActionGrant[] | undefined, level: 1 | 2 | 3 = 3): Frame {
  return { ...base, autonomy: { level, actionGrants: grants } };
}

test('bounded_act requires level 3 and an exact capability+verb grant', () => {
  const grant = { capability: 'dsh.approval', verb: 'allow_once', toolNames: ['bash'] };
  assert.equal(findBoundedActGrant(withGrants([grant], 2), 'dsh.approval', 'bash'), undefined);
  assert.equal(findBoundedActGrant(withGrants(undefined), 'dsh.approval', 'bash'), undefined);
  const hit = findBoundedActGrant(withGrants([grant]), 'dsh.approval', 'bash');
  assert.ok(hit);
  assert.equal(hit?.verb, 'allow_once');
  assert.equal(hit?.audit.allowed, true);
  assert.equal(findBoundedActGrant(withGrants([grant]), 'dsh.approval', 'edit'), undefined);
  assert.equal(findBoundedActGrant(withGrants([grant]), 'other.capability', 'bash'), undefined);
  assert.equal(findBoundedActGrant(withGrants([{ capability: 'dsh.approval', verb: 'allow_once' }]), 'dsh.approval', undefined), undefined);
  assert.equal(findBoundedActGrant(withGrants([{ capability: 'dsh.approval', verb: 'allow_once' }]), 'dsh.approval', ''), undefined);
});

test('bounded_act refuses ambiguity, expiry, unconfirmed policy and revoked (empty) grants', () => {
  const a = { capability: 'dsh.approval', verb: 'allow_once' };
  const b = { capability: 'dsh.approval', verb: 'reject' };
  assert.equal(findBoundedActGrant(withGrants([a, b]), 'dsh.approval', 'bash'), undefined);
  assert.equal(findBoundedActGrant(withGrants([{ ...a, expiresAt: '2000-01-01T00:00:00.000Z' }]), 'dsh.approval', 'bash'), undefined);
  assert.ok(findBoundedActGrant(withGrants([{ ...a, expiresAt: '2999-01-01T00:00:00.000Z' }]), 'dsh.approval', 'bash'));
  const unconfirmed = { ...base, raw: { policies: [] } };
  const policyGrant = { ...a, policyId: 'P-ATTN-02' };
  assert.equal(findBoundedActGrant({ ...unconfirmed, autonomy: { level: 3, actionGrants: [policyGrant] } }, 'dsh.approval', 'bash'), undefined);
  assert.ok(findBoundedActGrant({ ...base, raw: { policies: ['P-ATTN-02'] }, autonomy: { level: 3, actionGrants: [policyGrant] } }, 'dsh.approval', 'bash'));
  const declaredOnly: Frame = { ...base, raw: { policies: ['P-ATTN-01'] }, autonomy: { level: 3, actionGrants: [{ ...a, policyId: 'P-ATTN-01' }] } };
  assert.equal(findBoundedActGrant(declaredOnly, 'dsh.approval', 'bash'), undefined, 'a Frame-confirmed policy with no runtime consumer cannot authorize bounded action');
  const unknown: Frame = { ...base, raw: { policies: ['P-ATTN-99'] }, autonomy: { level: 3, actionGrants: [{ ...a, policyId: 'P-ATTN-99' }] } };
  assert.equal(findBoundedActGrant(unknown, 'dsh.approval', 'bash'), undefined, 'unknown policy ids cannot authorize bounded action');
  assert.equal(findBoundedActGrant(withGrants([]), 'dsh.approval', 'bash'), undefined);
});

test('normalizeAutonomy validates actionGrants and only permits them (nonempty) at level 3', () => {
  const good = normalizeAutonomy({ level: 3, actionGrants: [{ capability: ' dsh.approval ', verb: ' allow_once ', toolNames: ['bash'], policyId: 'P-ATTN-02' }] });
  assert.equal(good?.actionGrants?.[0].capability, 'dsh.approval');
  assert.equal(good?.actionGrants?.[0].verb, 'allow_once');
  assert.equal(normalizeAutonomy({ level: 2, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once' }] }), undefined);
  assert.equal(normalizeAutonomy({ level: 3, actionGrants: [{ capability: 'dsh.approval' }] }), undefined);
  assert.equal(normalizeAutonomy({ level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', expiresAt: 'not-a-date' }] }), undefined);
  assert.equal(normalizeAutonomy({ level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', toolNames: [3] }] }), undefined);
  assert.equal(normalizeAutonomy({ level: 3, actionGrants: [] })?.actionGrants?.length, 0);
});
test('wildcard granted stays usable when another grant mentions a probe-like tool; whitespace is normalized', () => {
  const wildcard = { capability: 'dsh.approval', verb: 'allow_once' };
  const namedReject = { capability: 'dsh.approval', verb: 'reject', toolNames: ['__hozo_any_tool_probe__'] };
  const f: Frame = { ...base, autonomy: { level: 3, actionGrants: [wildcard, namedReject] } };
  assert.ok(findBoundedActGrant(f, 'dsh.approval', 'bash'));
  assert.equal(hasUsableBoundedActGrant(f), true);
  const spacedCollision = { capability: 'dsh.approval', verb: 'reject', toolNames: [' __hozo_any_tool_probe__ '] };
  assert.equal(hasUsableBoundedActGrant({ ...base, autonomy: { level: 3, actionGrants: [wildcard, spacedCollision] } }), true);
  const normalized = normalizeAutonomy({ level: 3, actionGrants: [{ capability: 'dsh.approval', verb: 'allow_once', toolNames: [' bash '] }] });
  assert.deepEqual(normalized?.actionGrants?.[0]?.toolNames, ['bash']);
  assert.ok(findBoundedActGrant({ ...base, autonomy: normalized }, 'dsh.approval', 'bash'));
});
