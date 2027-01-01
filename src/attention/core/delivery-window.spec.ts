import test from 'node:test';
import assert from 'node:assert/strict';
import { allocationDeliveryState, defaultActForm, isGlanceState, windowArrivalForm, windowIsActive } from './delivery-window.js';
import type { Allocation, Frame, Window } from './types.js';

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

test('dated deferral is scheduled, due in its window, then missed; undated defer stays deferred', () => {
  const dated = { ...a, form: 'defer', windowDate: '2026-12-14' } as Allocation;
  const future = allocationDeliveryState({ ...dated, windowDate: '2026-12-15' }, frame, new Date(2026, 11, 14, 8, 30), false);
  assert.equal(future.kind, 'scheduled');
  assert.equal(future.due, false);
  assert.match(String(future.windowLabel), /w1 2026-12-15 09:00–10:00/);
  const inside = allocationDeliveryState(dated, frame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(inside.due, true);
  assert.equal(inside.kind, 'glance');
  const past = allocationDeliveryState(dated, frame, new Date(2026, 11, 14, 10, 30), false);
  assert.equal(past.kind, 'missed');
  assert.equal(past.due, false);
  const deepDated = allocationDeliveryState({ ...dated, windowId: 'w1' }, deepFrame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(deepDated.due, true);
  assert.equal(deepDated.kind, 'now');
  assert.equal(allocationDeliveryState({ ...a, form: 'defer' }, frame, new Date(2026, 11, 14, 9, 30), false).kind, 'deferred');
});

test('dated deferral respects weekday, quiet hours, and stale window ids', () => {
  const mondayOnly = { ...w, days: ['mon'] };
  const mondayFrame = { windows: [mondayOnly] } as Frame;
  const wrongDay = allocationDeliveryState({ ...a, form: 'defer', windowDate: '2026-12-15' }, mondayFrame, new Date(2026, 11, 15, 9, 30), false);
  assert.equal(wrongDay.due, false);
  assert.equal(wrongDay.kind, 'missed', 'a deferral must not become due on a day its window does not occur');
  const quietFrame = { windows: [w], quiet: [{ start: '09:00', end: '11:00', days: ['all'] }] } as Frame;
  const quietState = allocationDeliveryState({ ...a, form: 'defer', windowDate: '2026-12-14' }, quietFrame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(quietState.due, false, 'a dated deferral must wait out overlapping quiet hours');
  assert.equal(quietState.kind, 'scheduled');
  const stale = allocationDeliveryState({ ...a, form: 'defer', windowId: 'stale', windowDate: '2026-12-14' }, frame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(stale.due, true, 'a stale window id should fall back to an active configured window on the promised date');
  assert.equal(stale.windowId, 'w1');
  const noActive = allocationDeliveryState({ ...a, form: 'defer', windowId: 'stale', windowDate: '2026-12-14' }, frame, new Date(2026, 11, 14, 8, 30), false);
  assert.equal(noActive.kind, 'scheduled', 'a same-day dated deferral with no active window must stay scheduled until a window opens');
});

test('dated deferral window arrivals use glance budget when the window is glance', () => {
  const dated = { ...a, form: 'defer', windowDate: '2026-12-14' } as Allocation;
  const glanceState = allocationDeliveryState(dated, frame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(glanceState.kind, 'glance');
  assert.equal(windowArrivalForm(dated, glanceState), 'batch');
  const deepState = allocationDeliveryState({ ...dated, windowId: 'w1' }, deepFrame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(deepState.kind, 'now');
  assert.equal(windowArrivalForm({ ...dated, windowId: 'w1' }, deepState), 'now');
});

test('focus due states use now budget even for batch allocations', () => {
  const batch = { ...a, form: 'batch', windowId: 'w1', windowDate: '2026-12-14' } as Allocation;
  const pulled = { ...batch, pulledNow: true };
  const pulledState = allocationDeliveryState(pulled, frame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(pulledState.kind, 'resurfaced');
  assert.equal(isGlanceState(pulledState, pulled), false);
  assert.equal(windowArrivalForm(pulled, pulledState), 'now');
  const urgent = { ...batch, urgent: true };
  const urgentState = allocationDeliveryState(urgent, frame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(windowArrivalForm(urgent, urgentState), 'now');
  const windowless = { ...batch, windowId: undefined };
  const windowlessState = allocationDeliveryState(windowless, frame, new Date(2026, 11, 14, 9, 30), false);
  assert.equal(windowlessState.kind, 'unscheduled');
  assert.equal(isGlanceState(windowlessState, windowless), true);
  assert.equal(windowArrivalForm(windowless, windowlessState), 'batch');
});
