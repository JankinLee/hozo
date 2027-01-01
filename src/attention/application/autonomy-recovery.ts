import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, linkSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { Ledger } from '../infrastructure/ledger.js';
import type { LedgerEvent } from '../core/types.js';

export interface AutonomyTransactionJournal {
  txId: string;
  framePath: string;
  ledgerPath: string;
  beforeHash: string;
  afterText: string;
  events: LedgerEvent[];
}

export function autonomyTransactionPath(framePath: string): string {
  return framePath + '.autonomy-tx.json';
}

export function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function writeTextAtomic(target: string, text: string): void {
  // Respect a read-only existing target on POSIX too: rename over it would otherwise bypass the file mode.
  if (existsSync(target)) accessSync(target, constants.W_OK);
  const tmp = target + '.tmp-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(16).slice(2);
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, target);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

/** Advisory file lock (atomic hardlink owner record). A dead owner's lock is reclaimed. */
export function acquireFileLock(lockPath: string): () => void {
  for (let attempt = 0; attempt < 3; attempt++) {
    const token = randomUUID();
    const tmp = lockPath + '.tmp-' + token;
    try {
      // Publish a complete owner record atomically: hardlink only succeeds if lockPath did not exist.
      writeFileSync(tmp, JSON.stringify({ pid: process.pid, token }), 'utf8');
      linkSync(tmp, lockPath);
      try { unlinkSync(tmp); } catch {}
      let released = false;
      return () => {
        if (released) return;
        released = true;
        try { const raw = readFileSync(lockPath, 'utf8'); let owner: any = null; try { owner = JSON.parse(raw); } catch {} if (owner?.token === token) unlinkSync(lockPath); } catch {}
      };
    } catch (error: any) {
      try { unlinkSync(tmp); } catch {}
      if (error?.code !== 'EEXIST') throw error;
      let raw = ''; try { raw = readFileSync(lockPath, 'utf8'); } catch {}
      let owner: any = null; try { owner = JSON.parse(raw); } catch { owner = { pid: Number(raw) }; }
      const pid = Number(owner?.pid);
      if (!Number.isInteger(pid) || pid <= 0 || processAlive(pid)) throw new Error('autonomy frame lock is busy: ' + lockPath);
      // Reclaim a dead owner's lock by atomically moving it aside and verifying we moved the same stale record.
      const stalePath = lockPath + '.stale-' + token;
      try { renameSync(lockPath, stalePath); } catch { continue; }
      let movedRaw = ''; try { movedRaw = readFileSync(stalePath, 'utf8'); } catch {}
      if (movedRaw === raw) { try { unlinkSync(stalePath); } catch {} continue; }
      try { if (!existsSync(lockPath)) renameSync(stalePath, lockPath); else unlinkSync(stalePath); } catch {}
      throw new Error('autonomy frame lock is busy: ' + lockPath);
    }
  }
  throw new Error('autonomy frame lock could not be acquired: ' + lockPath);
}

/** Per-frame advisory lock used by every autonomy commit and recovery path. */
export function acquireAutonomyFrameLock(framePath: string): () => void {
  return acquireFileLock(framePath + '.autonomy.lock');
}

/**
 * Resume an explicit per-frame autonomy transaction. All callers run this synchronously in one Node
 * critical section (no await between the hash check and atomic rename), so same-process writers cannot
 * interleave; external editors must not touch a Frame while its journal exists. The journal is CAS-bound to the before text hash;
 * ledger and frame paths must match, existing tx events must be a valid prefix, and all tx events are
 * tagged with the same txId. Mismatch keeps the journal and returns false (no guess, no overwrite).
 */
export function recoverAutonomyTransaction(framePath: string, ledgerPath: string): boolean {
  if (!existsSync(autonomyTransactionPath(framePath))) return false;
  let release: () => void;
  try { release = acquireAutonomyFrameLock(framePath); } catch { return false; }
  try { return recoverAutonomyTransactionLocked(framePath, ledgerPath); } finally { release(); }
}

function recoverAutonomyTransactionLocked(framePath: string, ledgerPath: string): boolean {
  const journalPath = autonomyTransactionPath(framePath);
  if (!existsSync(journalPath)) return false;
  let tx: AutonomyTransactionJournal;
  try { tx = JSON.parse(readFileSync(journalPath, 'utf8')) as AutonomyTransactionJournal; } catch { return false; }
  if (!tx || typeof tx.framePath !== 'string' || typeof tx.ledgerPath !== 'string'
    || resolve(tx.framePath) !== resolve(framePath) || resolve(tx.ledgerPath) !== resolve(ledgerPath)) return false;
  if (typeof tx.txId !== 'string' || tx.txId.length === 0) return false;
  if (typeof tx.beforeHash !== 'string' || !tx.beforeHash || typeof tx.afterText !== 'string' || !Array.isArray(tx.events)) return false;
  if (!tx.events.every(e => e && (e as any).txId === tx.txId)) return false;
  try {
    const ledger = new Ledger(ledgerPath);
    const same = (ledger.all() as any[]).filter(e => e.txId === tx.txId);
    if (same.length > tx.events.length) return false;
    for (let i = 0; i < same.length; i++) {
      if (!isDeepStrictEqual(same[i], tx.events[i])) return false;
    }
    const current = readFileSync(framePath, 'utf8');
    let frameToWrite: string | undefined;
    if (current === tx.afterText) frameToWrite = undefined;
    else if (sha256Text(current) === tx.beforeHash) frameToWrite = tx.afterText;
    else return false;
    for (let i = same.length; i < tx.events.length; i++) ledger.append(tx.events[i]);
    if (frameToWrite !== undefined) writeTextAtomic(framePath, frameToWrite);
    unlinkSync(journalPath);
    return true;
  } catch {
    return false;
  }
}
