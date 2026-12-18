import test from 'node:test';
import assert from 'node:assert/strict';
import { renderTrace, traceRequest } from './core/trace.js';
import type { LedgerEvent } from './core/types.js';

const events: LedgerEvent[] = [
  { kind: 'request_received', at: 't0', request: { id: 'r1', source: 'claude', summary: 'x', class: 'decide', priority: 2 } },
  { kind: 'judge', at: 't1', requestId: 'r1', judged: { class: 'decide', priority: 2, v: { disagreement: 0.5, monitor: 0.2, option: 0.2, risk: 0.2 }, form: 'now', rationale: 'x' } },
  { kind: 'prepared', at: 't2', requestId: 'r1', prepared: { requestId: 'r1', kind: 'decision_brief', content: 'x', createdAt: 't2' } },
  { kind: 'allocation', at: 't3', allocation: { requestIds: ['r1'], disposition: 'accept', release: 'wait', execution: 'n/a', form: 'now', priority: 2, visibility: 'surfaced', mergedFrom: [], priorRefs: [], bucket: 'exception', revision: 1, reason: 'decide', decidedAt: 't3', cutRef: 'cut:r1:1' } },
  { kind: 'distinction', at: 't3b', distinction: {
    id: 'cut:r1:1', requestId: 'r1', at: 't3b', cut: 'allocation', frameRef: 'work@6', inside: ['class=decide'], outside: [], assumptions: [], withheld: [], basis: 'rule',
    cutR: { inside: ['source=claude'], outside: [], withheld: [], basis: ['request', 'rule'] },
    cutI: { inside: ['id=r1'], outside: [], withheld: [], basis: ['normalize', 'merge'] },
    cutJ: { inside: ['disposition=accept'], outside: [], withheld: [], basis: ['allocation', 'decide'] },
    cutH: { inside: ['frame=work@6'], outside: [], withheld: [], basis: ['frame:human'] },
  } },
  { kind: 'surfaced', at: 't4', requestId: 'r1' },
  { kind: 'delivery', at: 't5', requestId: 'r1', form: 'now', override: true },
];

test('trace follows the request through judge, allocation and delivery', () => {
  const lines = traceRequest(events, 'r1');
  assert.deepEqual(lines.map(l => l.kind), [
    'request_received', 'judge', 'prepared', 'allocation', 'distinction', 'distinction', 'distinction', 'distinction', 'surfaced', 'delivery',
  ]);
  assert.match(lines[3].text, /bucket=exception/);
  assert.match(lines[4].text, /cut_R/);
  assert.match(lines[7].text, /cut_H/);
  assert.match(lines[9].text, /override/);
  const text = renderTrace('r1', lines);
  assert.match(text, /trace r1/);
  assert.match(text, /allocation/);
});

test('trace of an unknown request is explicit', () => {
  assert.match(renderTrace('nope', traceRequest(events, 'nope')), /\(no events\)/);
});

test('frame_changed events are traceable', () => {
  const lines = traceRequest([{ kind: 'frame_changed', at: 't', version: 2, reason: 'ui update' }], 'r1');
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /frame_changed v2/);
});

test('trace fails closed for missing cutRef and foreign cutRef, and accepts revision history', () => {
  const noCut: LedgerEvent[] = events.map(e => e.kind === 'allocation' ? { ...e, allocation: { ...e.allocation, cutRef: undefined } } as LedgerEvent : e);
  assert.match(traceRequest(noCut, 'r1').map(l => l.text).join('\n'), /cut integrity FAILED: missing cutRef/);
  const d0 = events.find(e => e.kind === 'distinction')!;
  const foreignD = d0.kind === 'distinction' ? { ...d0.distinction, id: 'cut:r2:1', requestId: 'r2' } : null;
  const foreignBase: LedgerEvent[] = [...events, ...(foreignD ? [{ kind: 'distinction', at: 't9', distinction: foreignD } as LedgerEvent] : [])];
  const foreignEvents: LedgerEvent[] = foreignBase.map(e => e.kind === 'allocation' ? { ...e, allocation: { ...e.allocation, cutRef: 'cut:r2:1' } } as LedgerEvent : e);
  assert.match(traceRequest(foreignEvents, 'r1').map(l => l.text).join('\n'), /cut integrity FAILED: request mismatch/);
  const allocEvent = events.find(e => e.kind === 'allocation')!;
  const distEvent = events.find(e => e.kind === 'distinction')!;
  if (allocEvent.kind === 'allocation' && distEvent.kind === 'distinction') {
    const oldA: LedgerEvent = { ...allocEvent, allocation: { ...allocEvent.allocation, revision: 1, cutRef: 'cut:r1:1' } };
    const newA: LedgerEvent = { ...allocEvent, allocation: { ...allocEvent.allocation, revision: 2, cutRef: 'cut:r1:2' } };
    const oldD: LedgerEvent = { ...distEvent, distinction: { ...distEvent.distinction, id: 'cut:r1:1' } };
    const newD: LedgerEvent = { ...distEvent, distinction: { ...distEvent.distinction, id: 'cut:r1:2' } };
    const history: LedgerEvent[] = [events[0], oldA, oldD, newA, newD];
    assert.doesNotMatch(traceRequest(history, 'r1').map(l => l.text).join('\n'), /cut integrity FAILED/);
  }
});

test('trace fails closed for incomplete or missing cuts', () => {
  const incomplete = events.map(e => e.kind === 'distinction' ? { ...e, distinction: { ...e.distinction, cutH: undefined } } : e);
  assert.match(traceRequest(incomplete, 'r1').map(l => l.text).join('\n'), /cut integrity FAILED/);
  const missing = events.filter(e => e.kind !== 'distinction');
  assert.match(traceRequest(missing, 'r1').map(l => l.text).join('\n'), /cut integrity FAILED: missing distinction/);
  const tampered = events.map(e => e.kind === 'allocation' ? { ...e, allocation: { ...e.allocation, cutRef: 'cut:r1:999' } } : e);
  assert.match(traceRequest(tampered, 'r1').map(l => l.text).join('\n'), /cut integrity FAILED/);
});
