import type { Allocation, Frame, Window } from './types.js';
import { ATTN_UNAVAILABLE_REASON, isAttnUnavailableReason } from './model-readiness.js';
import { isQuiet } from './budget.js';

export interface DeliveryState {
  due: boolean;
  kind: 'urgent' | 'now' | 'glance' | 'scheduled' | 'missed' | 'resurfaced' | 'deferred' | 'unscheduled' | 'listed';
  windowId?: string;
  windowLabel?: string;
  reason: string;
}

function minutes(hhmm: string): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm);
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

export function defaultActForm(a?: Allocation | null): Allocation['form'] {
  if (!a) return 'now';
  return a.form === 'defer' ? 'now' : a.form;
}

/** The single surface/arrival rule for whether a due item is glance or focus. */
export function isGlanceState(ds: Pick<DeliveryState, 'kind'>, a: Pick<Allocation, 'form'>): boolean {
  return ds.kind === 'glance' || (a.form === 'batch' && ds.kind === 'unscheduled');
}

/** Window arrivals must consume the same budget bucket the surface actually shows (glance vs deep). */
export function windowArrivalForm(a: Allocation, deliveryState: DeliveryState | undefined): Allocation['form'] {
  if (!deliveryState) return defaultActForm(a);
  if (isGlanceState(deliveryState, a)) return 'batch';
  if (deliveryState.due) return 'now';
  return defaultActForm(a);
}

export function windowIsActive(w: Window, now: Date): boolean {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  if (w.days && w.days.length && !w.days.includes(days[now.getDay()]) && !w.days.includes('all')) return false;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const start = minutes(w.start), end = minutes(w.end);
  return Number.isFinite(start) && Number.isFinite(end) && nowMin >= start && nowMin < end;
}

function windowAcceptsDate(w: Window, date: string): boolean {
  if (!w.days || w.days.length === 0 || w.days.includes('all')) return true;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!m) return true;
  const day = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getDay()];
  return w.days.includes(day);
}

export function allocationDeliveryState(a: Allocation, frame: Frame | null | undefined, now: Date, resurfaced: boolean): DeliveryState {
  // Owner alignment 2026-12-18: when A_attn is unavailable (no Judge/Prepare), human attention must
  // not be gated by configured windows/quiet/priority. Such requests land in focus immediately.
  if (a.reason === ATTN_UNAVAILABLE_REASON || isAttnUnavailableReason(a.reason)) return { due: true, kind: 'now', reason: 'Hozo not ready: present now without window gate' };
  if (resurfaced) return { due: true, kind: 'resurfaced', windowId: a.windowId, reason: 'resurfaced by user' };
  if (!frame) return { due: true, kind: 'listed', windowId: a.windowId, reason: 'no frame: legacy pending view' };
  if (a.urgent) return { due: true, kind: 'urgent', windowId: a.windowId, reason: 'urgent: high-salience delivery may cross normal window' };
  if (a.pulledNow) return { due: true, kind: 'resurfaced', windowId: a.windowId, reason: 'user pull now override' };
  if (a.form === 'defer') {
    // A deferral with an explicit dated window is a scheduling promise, not an indefinite Hozo pause.
    // Honor the promised window and its day/quiet rules: future => scheduled, active => due, past/missing => missed.
    // Only a deferral without a dated window stays in the deferred debt state.
    if (a.windowDate) {
      const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
      const win = a.windowId ? (frame.windows || []).find(x => x.id === a.windowId) : undefined;
      const label = win ? win.id + ' ' + a.windowDate + ' ' + win.start + '–' + win.end : undefined;
      if (today > a.windowDate) return { due: false, kind: 'missed', windowId: a.windowId, ...(label ? { windowLabel: label } : {}), reason: 'deferred item missed its window on ' + a.windowDate };
      if (today < a.windowDate) return { due: false, kind: 'scheduled', windowId: a.windowId, ...(label ? { windowLabel: label } : {}), reason: 'deferred item waiting for its dated window' };
      if (win) {
        if (!windowAcceptsDate(win, a.windowDate)) return { due: false, kind: 'missed', windowId: win.id, windowLabel: label, reason: 'deferred item window does not occur on ' + a.windowDate };
        const nowMin = now.getHours() * 60 + now.getMinutes();
        if (nowMin >= minutes(win.end)) return { due: false, kind: 'missed', windowId: win.id, windowLabel: label, reason: 'deferred item missed its window on ' + a.windowDate };
        if (nowMin < minutes(win.start)) return { due: false, kind: 'scheduled', windowId: win.id, windowLabel: label, reason: 'deferred item waiting for its dated window' };
        if (isQuiet(frame, now)) return { due: false, kind: 'scheduled', windowId: win.id, windowLabel: label, reason: 'deferred item waiting for quiet hours to end' };
        return { due: true, kind: win.depth === 'glance' ? 'glance' : 'now', windowId: win.id, windowLabel: label, reason: 'deferred item due in its dated window' };
      }
      // Dated but no resolvable window id: use an active configured window today instead of stranding the item.
      const active = (frame.windows || []).find(w => windowIsActive(w, now));
      if (active) {
        const activeLabel = active.id + ' ' + a.windowDate + ' ' + active.start + '–' + active.end;
        if (isQuiet(frame, now)) return { due: false, kind: 'scheduled', windowId: active.id, windowLabel: activeLabel, reason: 'deferred item waiting for quiet hours to end' };
        return { due: true, kind: active.depth === 'glance' ? 'glance' : 'now', windowId: active.id, windowLabel: activeLabel, reason: 'deferred item due in an active window; original window not found' };
      }
      return { due: false, kind: 'scheduled', windowId: a.windowId, reason: 'deferred item waiting for an active window' };
    }
    return { due: false, kind: 'deferred', windowId: a.windowId, reason: 'deferred to debt' };
  }
  if (a.form === 'now') {
    const candidates = (frame.windows || []).filter(w => w.depth !== 'glance');
    const today = now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-' + String(now.getDate()).padStart(2, '0');
    if (a.windowDate && today > a.windowDate) return { due: false, kind: 'missed', windowId: a.windowId, reason: 'now-form missed its window on ' + a.windowDate };
    if (a.windowDate && today < a.windowDate) return { due: false, kind: 'scheduled', windowId: a.windowId, windowLabel: 'next window', reason: 'now-form waiting for its dated window' };
    if (a.windowDate) {
      const w = candidates.find(x => x.id === a.windowId) || candidates.find(x => windowIsActive(x, now));
      if (w && windowIsActive(w, now)) return { due: true, kind: 'now', windowId: w.id, windowLabel: w.id + ' ' + w.start + '–' + w.end, reason: 'now-form within active deep/medium window' };
      if (w && now.getHours() * 60 + now.getMinutes() >= minutes(w.end)) return { due: false, kind: 'missed', windowId: w.id, reason: 'now-form missed its window on ' + a.windowDate };
      return { due: false, kind: 'scheduled', windowId: w?.id, windowLabel: 'next window', reason: 'now-form waiting for an active window' };
    }
    const active = candidates.find(w => windowIsActive(w, now));
    if (active) return { due: true, kind: 'now', windowId: active.id, windowLabel: active.id + ' ' + active.start + '–' + active.end, reason: 'now-form within active window' };
    return { due: false, kind: 'scheduled', windowId: a.windowId, windowLabel: 'next window', reason: 'now-form waiting for an active window' };
  }
  if (a.form === 'batch') {
    if (!a.windowId) return { due: true, kind: 'unscheduled', reason: 'batch has no window; listed' };
    const w = (frame.windows || []).find(x => x.id === a.windowId);
    if (!w) return { due: true, kind: 'unscheduled', windowId: a.windowId, reason: 'window id not in frame; listed' };
    const label = w.id + ' ' + w.start + '–' + w.end + (w.days && w.days.length ? ' (' + w.days.join(',') + ')' : '');
    if (a.windowDate) {
      const [y, mo, da] = a.windowDate.split('-').map(Number);
      const [sh, sm] = w.start.split(':').map(Number);
      const [eh, em] = w.end.split(':').map(Number);
      const start = new Date(y, mo - 1, da, sh, sm).getTime();
      const end = new Date(y, mo - 1, da, eh, em).getTime();
      const datedLabel = w.id + ' ' + a.windowDate + ' ' + w.start + '–' + w.end;
      if (now.getTime() >= end) return { due: false, kind: 'missed', windowId: w.id, windowLabel: datedLabel, reason: 'missed its window on ' + a.windowDate };
      if (now.getTime() >= start && now.getTime() < end) return { due: true, kind: 'glance', windowId: w.id, windowLabel: datedLabel, reason: 'glance window is active' };
      return { due: false, kind: 'scheduled', windowId: w.id, windowLabel: datedLabel, reason: 'waiting for its dated window' };
    }
    if (windowIsActive(w, now)) return { due: true, kind: 'glance', windowId: w.id, windowLabel: label, reason: 'glance window is active' };
    return { due: false, kind: 'scheduled', windowId: w.id, windowLabel: label, reason: 'waiting for its window' };
  }
  return { due: true, kind: 'listed', windowId: a.windowId, reason: 'accepted and listed' };
}
