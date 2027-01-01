import type { LedgerEvent } from './types.js';
import { resolveDistinction } from './distinction.js';

export interface TraceLine {
  at: string;
  kind: LedgerEvent['kind'];
  text: string;
}

export function traceRequest(events: LedgerEvent[], requestId: string): TraceLine[] {
  const lines: TraceLine[] = [];
  const distinctionsById = new Map<string, any>();
  for (const e of events) if (e.kind === 'distinction') distinctionsById.set(e.distinction.id, e.distinction);
  const push = (e: LedgerEvent, text: string): void => {
    lines.push({ at: e.at, kind: e.kind, text });
  };
  for (const e of events) {
    if (e.kind === 'request_received') {
      if (e.request.id !== requestId) continue;
      push(e, 'received from ' + e.request.source + ' class=' + e.request.class + ' priority=' + e.request.priority);
    } else if (e.kind === 'merge') {
      if (!e.requestIds.includes(requestId)) continue;
      push(e, 'merged ' + e.requestIds.join(', ') + ' → ' + e.into);
    } else if (e.kind === 'policy_hit') {
      if (e.requestId !== requestId) continue;
      push(e, e.policyId);
    } else if (e.kind === 'judge') {
      if (e.requestId !== requestId) continue;
      push(e, 'class=' + e.judged.class + ' priority=' + e.judged.priority + ' form=' + e.judged.form + ' v=' + JSON.stringify(e.judged.v));
    } else if (e.kind === 'distinction') {
      const d = e.distinction;
      const mergedAlias = (d.cutI?.inside ?? []).some(v => v.startsWith('mergedFrom=') && v.slice('mergedFrom='.length).split(',').includes(requestId));
      if (d.requestId !== requestId && !mergedAlias) continue;
      const cutLine = (label: string, cut: { inside: string[]; outside: string[]; withheld: string[]; refs?: string[] }): string =>
        label + ' inside=' + cut.inside.join(',') + (cut.outside.length ? ' outside=' + cut.outside.join(',') : '') + (cut.withheld.length ? ' withheld=' + cut.withheld.join(',') : '') + (cut.refs?.length ? ' refs=' + cut.refs.join(',') : '');
      if (d.cutR && d.cutI && d.cutJ && d.cutH) {
        push(e, cutLine('cut_R', d.cutR));
        push(e, cutLine('cut_I', d.cutI));
        push(e, cutLine('cut_J', d.cutJ));
        push(e, cutLine('cut_H', d.cutH));
      } else {
        push(e, 'cut integrity FAILED: incomplete cuts for ' + d.id);
      }
    } else if (e.kind === 'prepared') {
      if (e.requestId !== requestId) continue;
      push(e, (e.prepared.engine ?? 'template') + ' ' + e.prepared.kind);
      const tr = e.prepared.transform;
      if (tr) push(e, 'transform ' + tr.kind + (tr.mergedFrom?.length ? ' mergedFrom=' + tr.mergedFrom.join(',') : '') + (tr.windowId ? ' window=' + tr.windowId : '') + (tr.withheld.length ? ' withheld=' + tr.withheld.join(',') : '') + (tr.disclosure ? ' disclosure=' + tr.disclosure.level : ''));
    } else if (e.kind === 'allocation') {
      if (!e.allocation.requestIds.includes(requestId)) continue;
      push(e, e.allocation.disposition + '/' + e.allocation.form + ' bucket=' + (e.allocation.bucket ?? '?') + ' priority=' + e.allocation.priority + ' reason=' + e.allocation.reason + (e.allocation.revision ? ' rev=' + e.allocation.revision : ''));
    } else if (e.kind === 'surfaced') {
      if (e.requestId !== requestId) continue;
      push(e, 'shown in inbox');
    } else if (e.kind === 'delivery') {
      if (e.requestId !== requestId) continue;
      push(e, 'form=' + e.form + (e.override ? ' override' : '') + (e.edited ? ' edited' : ''));
    } else if (e.kind === 'acted') {
      if (e.requestId !== requestId) continue;
      push(e, 'acted form=' + e.form + (e.override ? ' override' : '') + (e.edited ? ' edited' : ''));
    } else if (e.kind === 'delivery_blocked') {
      if (e.requestId !== requestId) continue;
      push(e, 'blocked: ' + e.reason);
    } else if (e.kind === 'defer') {
      if (e.requestId !== requestId) continue;
      push(e, (e.reason ?? 'deferred') + (e.until ? ' until ' + e.until : ''));
    } else if (e.kind === 'resurface') {
      if (e.requestId !== requestId) continue;
      push(e, 'resurfaced');
    } else if (e.kind === 'unpull') {
      if (e.requestId !== requestId) continue;
      push(e, 'unpulled');
    } else if (e.kind === 'ignore') {
      if (e.requestId !== requestId) continue;
      push(e, 'ignored');
    } else if (e.kind === 'action') {
      if (e.requestId !== requestId) continue;
      push(e, e.action.level + ' ' + e.action.kind + ' ' + e.action.status + (e.action.dryRun ? ' dry-run' : ''));
    } else if (e.kind === 'regret') {
      if (e.requestId !== requestId) continue;
      push(e, 'regret ' + e.regret.type + (e.regret.note ? ': ' + e.regret.note : ''));
    } else if (e.kind === 'resolution') {
      if (e.resolution.requestId !== requestId) continue;
      push(e, 'resolution ' + e.resolution.status + (e.resolution.verb ? ' ' + e.resolution.verb : '') + (e.resolution.receipt?.outcome ? ' outcome=' + e.resolution.receipt.outcome : '') + (e.resolution.error ? ' error=' + e.resolution.error : ''));
    } else if (e.kind === 'escapes') {
      if (e.requestId !== requestId) continue;
      push(e, 'escapes ' + e.hits.map(h => h.type).join(' · '));
    } else if (e.kind === 'frame_changed') {
      push(e, 'frame_changed v' + e.version + (e.reason ? ' · ' + e.reason : ''));
    } else if (e.kind === 'archive') {
      if (!e.requestIds.includes(requestId)) continue;
      push(e, 'archived scope=' + e.scope + ' reason=' + e.reason + ' by=' + e.actor + (e.source ? ' source=' + e.source : '') + (e.sessionId ? ' session=' + e.sessionId : '') + (e.triggerRequestId !== requestId ? ' trigger=' + e.triggerRequestId : '') + (e.operationId ? ' op=' + e.operationId : ''));
    } else if (e.kind === 'held_archive') {
      if (e.requestId !== requestId) continue;
      push(e, 'held archived (legacy)');
    }
  }
  const latestAlloc = [...events].reverse().find((x): x is Extract<LedgerEvent, { kind: 'allocation' }> => x.kind === 'allocation' && x.allocation.requestIds.includes(requestId))?.allocation;
  if (latestAlloc) {
    const primary = latestAlloc.requestIds[0];
    const resolved = primary ? resolveDistinction(latestAlloc, primary, distinctionsById) : { ok: false as const, error: 'missing allocation id' };
    if (!resolved.ok) lines.push({ at: latestAlloc.decidedAt, kind: 'distinction', text: 'cut integrity FAILED: ' + (resolved.error ?? 'invalid cut') });
  }
  return lines;
}

export function renderTrace(requestId: string, lines: TraceLine[]): string {
  if (lines.length === 0) return 'trace ' + requestId + String.fromCharCode(10) + '(no events)';
  return ['trace ' + requestId, ...lines.map(l => l.at + '  ' + l.kind.padEnd(16) + '  ' + l.text)].join(String.fromCharCode(10));
}
