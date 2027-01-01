import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { selfUsePath } from '../infrastructure/home.js';
import type { LedgerEvent } from '../core/types.js';
import { humanDeliveryEvents } from '../core/metrics.js';
import { activeLedgerEvents, distinctRequestReceipts } from '../core/archive.js';

export interface SelfUseState {
  startedAt: string;
  targetDays: number;
}

export interface SelfUseStatus {
  startedAt: string;
  targetDays: number;
  elapsedDays: number;
  fullDays: number;
  requests: number;
  acts: number;
  meetsRequests: boolean;
  meetsActs: boolean;
  complete: boolean;
}

export function readSelfUse(path = selfUsePath()): SelfUseState | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<SelfUseState>;
    if (typeof raw.startedAt !== "string" || !Number.isFinite(Date.parse(raw.startedAt))) return null;
    return { startedAt: raw.startedAt, targetDays: typeof raw.targetDays === "number" ? raw.targetDays : 7 };
  } catch {
    return null;
  }
}

export function startSelfUse(path = selfUsePath(), now = new Date(), targetDays = 7): SelfUseState {
  const existing = readSelfUse(path);
  if (existing) return existing;
  const state: SelfUseState = { startedAt: now.toISOString(), targetDays };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2) + String.fromCharCode(10), "utf8");
  return state;
}

export function selfUseStatus(state: SelfUseState, events: LedgerEvent[], now = new Date()): SelfUseStatus {
  const start = Date.parse(state.startedAt);
  const elapsedMs = Math.max(0, now.getTime() - start);
  const fullDays = Math.floor(elapsedMs / 86400000);
  const active = activeLedgerEvents(events);
  const window = active.filter(e => { const at = Date.parse(e.at); return Number.isFinite(at) && at >= start; });
  // Distinct requests by original receipt: merge amendments never count toward the self-use gate.
  const requests = distinctRequestReceipts(active).filter(e => { const at = Date.parse(e.at); return Number.isFinite(at) && at >= start; }).length;
  const acts = humanDeliveryEvents(window).length;
  const meetsRequests = requests >= 20;
  const meetsActs = acts >= 3;
  return {
    startedAt: state.startedAt,
    targetDays: state.targetDays,
    elapsedDays: Math.min(state.targetDays, fullDays + 1),
    fullDays,
    requests,
    acts,
    meetsRequests,
    meetsActs,
    complete: elapsedMs >= state.targetDays * 86400000 && meetsRequests && meetsActs,
  };
}

export function renderSelfUse(status: SelfUseStatus): string {
  const remainingDays = Math.max(0, status.targetDays - status.fullDays);
  return [
    "self-use · day " + status.elapsedDays + "/" + status.targetDays + " · requests " + status.requests + "/20 · acts " + status.acts + "/3",
    "started " + status.startedAt,
    status.complete
      ? "COMPLETE"
      : "in progress · " + remainingDays + " day(s) left" + (status.meetsRequests ? "" : " · " + (20 - status.requests) + " request(s)") + (status.meetsActs ? "" : " · " + (3 - status.acts) + " act(s)"),
  ].join(String.fromCharCode(10));
}
