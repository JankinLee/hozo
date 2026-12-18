import test from 'node:test';
import assert from 'node:assert/strict';
import { allocationDeliveryState, defaultActForm, windowIsActive } from './core/delivery-window.js';
import type { Allocation, Frame, Window } from './core/types.js';

const w: Window = { id: 'w1', start: '09:00', end: '10:00', depth: 'glance', days: ['all'] };
const frame = { windows: [w] } as Frame;
const deepFrame = { windows: [{ ...w, depth: 'deep' }] } as Frame;
const a = { form: 'batch', windowId: 'w1' } as Allocation;

test('batch allocation is due only inside its declared window', () => {
  const early = new Date(2026, 11, 14, 8, 30);
  const inside = new Date(2026, 11, 14, 9, 30);
  const atEnd = new Date(2026, 11, 14, 10, 0);
  assert.equal(allocationDeliveryState(a, frame, early, false).due, false);
  assert.equal(allocationDeliveryState(a, frame, early, false).kind, 'scheduled');
  assert.equal(allocationDeliveryState(a, frame, inside, false).due, true);
  assert.equal(allocationDeliveryState(a, frame, inside, false).kind, 'glance');
  assert.equal(allocationDeliveryState(a, frame, atEnd, false).due, false);
});

test('non-urgent now waits for an active window; resurfaced remains visible; defer does not', () => {
  const early = new Date(2026, 11, 14, 2, 0);
  const inside = new Date(2026, 11, 14, 9, 30);
  assert.equal(allocationDeliveryState({ ...a, form: 'now', windowId: undefined }, deepFrame, early, false).due, false);
  assert.equal(allocationDeliveryState({ ...a, form: 'now', windowId: undefined }, deepFrame, inside, false).due, true);
  assert.equal(allocationDeliveryState({ ...a, form: 'now', windowId: undefined }, frame, inside, false).due, false);
  assert.equal(allocationDeliveryState({ ...a, form: 'defer' }, frame, early, true).due, true);
  assert.equal(allocationDeliveryState({ ...a, windowId: 'missing' }, frame, early, false).kind, 'unscheduled');
  assert.equal(allocationDeliveryState({ ...a, form: 'defer' }, frame, early, false).due, false);
});

test('default act form follows allocation form except deferred resurface uses now', () => {
  assert.equal(defaultActForm(a), 'batch');
  assert.equal(defaultActForm({ ...a, form: 'now' }), 'now');
  assert.equal(defaultActForm({ ...a, form: 'defer' }), 'now');
  assert.equal(defaultActForm(undefined), 'now');
});

test('urgent allocation is due outside its window with urgent kind', () => {
  const early = new Date(2026, 11, 14, 8, 30);
  const s = allocationDeliveryState({ ...a, urgent: true }, frame, early, false);
  assert.equal(s.due, true);
  assert.equal(s.kind, 'urgent');
});

test('dated window separates scheduled / glance / missed occurrences', () => {
  const dated = { ...a, windowDate: '2026-12-14' };
  assert.equal(allocationDeliveryState(dated, frame, new Date(2026, 11, 14, 8, 30), false).kind, 'scheduled');
  assert.equal(allocationDeliveryState(dated, frame, new Date(2026, 11, 14, 9, 30), false).kind, 'glance');
  const missed = allocationDeliveryState(dated, frame, new Date(2026, 11, 14, 10, 30), false);
  assert.equal(missed.kind, 'missed');
  assert.equal(missed.due, false);
});

test('window day restriction is honored', () => {
  const day = ['sun','mon','tue','wed','thu','fri','sat'][new Date(2026, 11, 14).getDay()];
  assert.equal(windowIsActive({ ...w, days: [day] }, new Date(2026, 11, 14, 9, 30)), true);
  assert.equal(windowIsActive({ ...w, days: [day === 'mon' ? 'tue' : 'mon'] }, new Date(2026, 11, 14, 9, 30)), false);
});
