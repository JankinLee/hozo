import type { Allocation, Frame, Window } from './types.js';
import { ATTN_UNAVAILABLE_REASON } from './model-readiness.js';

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

export function windowIsActive(w: Window, now: Date): boolean {
  const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  if (w.days && w.days.length && !w.days.includes(days[now.getDay()]) && !w.days.includes('all')) return false;
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const start = minutes(w.start), end = minutes(w.end);
  return Number.isFinite(start) && Number.isFinite(end) && nowMin >= start && nowMin < end;
}

export function allocationDeliveryState(a: Allocation, frame: Frame | null | undefined, now: Date, resurfaced: boolean): DeliveryState {
  // Owner alignment 2026-12-18: when A_attn is unavailable (no Judge/Prepare), human attention must
  // not be gated by configured windows/quiet/priority. Such requests land in focus immediately.
  if (a.reason === ATTN_UNAVAILABLE_REASON) return { due: true, kind: 'now', reason: 'A_attn unavailable: present now without window gate' };
  if (resurfaced) return { due: true, kind: 'resurfaced', windowId: a.windowId, reason: 'resurfaced by user' };
  if (!frame) return { due: true, kind: 'listed', windowId: a.windowId, reason: 'no frame: legacy pending view' };
  if (a.urgent) return { due: true, kind: 'urgent', windowId: a.windowId, reason: 'urgent: high-salience delivery may cross normal window' };
  if (a.pulledNow) return { due: true, kind: 'resurfaced', windowId: a.windowId, reason: 'user pull now override' };
  if (a.form === 'defer') return { due: false, kind: 'deferred', windowId: a.windowId, reason: 'deferred to debt' };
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
