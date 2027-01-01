import test from 'node:test';
import assert from 'node:assert/strict';
import { renderFrictionFeed, scanFrictionFeed, writeFrictionFeed } from './friction-feed.js';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const now = new Date('2026-12-30T00:00:00.000Z');
const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
const req = (id: string, source: string, cls: string) => ({ id, source, summary: 'noise ' + id, class: cls, priority: 1 });

function fixture() {
  const events: any[] = [];
  for (const [id, minutes] of [['r-ign-1', 2880], ['r-ign-2', 2160], ['r-ign-3', 1440]] as const) {
    events.push({ kind: 'request_received', at: at(minutes), request: req(id, 'dsh', 'signal') });
    events.push({ kind: 'ignore', at: at(minutes - 1), requestId: id });
  }
  const resolution = (id: string, requestId: string, capability: string, status: string, minutes: number) => ({
    kind: 'resolution', at: at(minutes),
    resolution: { id, requestId, capability, status, attempt: 1, idempotencyKey: 'key-' + id, at: at(minutes) },
  });
  events.push(resolution('res-stale', 'r-stale', 'dsh.approval', 'submitted', 60));
  events.push(resolution('res-recent', 'r-recent', 'dsh.question', 'submitted', 10));
  events.push(resolution('res-ok', 'r-ok', 'dsh.question', 'submitted', 10));
  events.push(resolution('res-ok', 'r-ok', 'dsh.question', 'succeeded', 9));
  events.push(resolution('res-fail', 'r-fail', 'claude.permission', 'failed', 1440));
  events.push(resolution('res-old', 'r-old', 'claude.permission', 'failed', 14400));
  events.push(resolution('retry-fail', 'r-retry', 'dsh.question', 'failed', 2880));
  events.push(resolution('retry-ok', 'r-retry', 'dsh.question', 'succeeded', 1440));
  const dsh = (replyId: string, state: string, minutes: number) => ({
    kind: 'dsh_reply', at: at(minutes),
    reply: { replyId, itemId: 'item-' + replyId, sessionId: 's', text: 'reply', state, at: at(minutes), updatedAt: at(minutes) },
  });
  events.push(dsh('dsh-stuck', 'submitted', 50));
  events.push(dsh('dsh-stuck', 'accepted', 49));
  events.push(dsh('dsh-done', 'submitted', 50));
  events.push(dsh('dsh-done', 'completed', 49));
  const claude = (replyId: string, state: string, minutes: number) => ({
    kind: 'claude_reply', at: at(minutes),
    reply: { replyId, itemId: 'item-' + replyId, state, at: at(minutes), updatedAt: at(minutes) },
  });
  events.push(claude('claude-stuck', 'submitting', 60));
  events.push(claude('claude-stuck', 'running', 59));
  events.push(claude('claude-done', 'running', 60));
  events.push(claude('claude-done', 'succeeded', 59));
  events.push({ kind: 'held', at: at(120), requestId: 'held-stuck', reason: 'model_unavailable' });
  events.push({ kind: 'held', at: at(180), requestId: 'held-released', reason: 'model_unavailable' });
  events.push({ kind: 'held_release', at: at(60), requestId: 'held-released' });
  events.push({ kind: 'held', at: at(5), requestId: 'held-fresh', reason: 'model_unavailable' });
  // 7 final not-ready allocations in window: 3 legacy-form + 4 current-form.
  for (let i = 0; i < 7; i++) {
    const reason = i < 3 ? 'A_attn unavailable: judge/prepare not configured' : 'Hozo not ready: judge/prepare not configured';
    events.push({ kind: 'allocation', at: at(120 + i), allocation: { requestIds: ['fb-unready-' + i], reason } });
  }
  for (let i = 0; i < 3; i++) {
    // Final unjudged outcomes (judge never resolved): counted.
    events.push({ kind: 'allocation', at: at(180 + i), allocation: { requestIds: ['fb-unjudged-' + i], reason: 'outcome unjudged: present for human' } });
    // Transient pre-judge allocations superseded by a later absorb: not counted.
    events.push({ kind: 'allocation', at: at(200 + i), allocation: { requestIds: ['fb-transient-' + i], reason: 'outcome unjudged: present for human' } });
    events.push({ kind: 'allocation', at: at(199 - i), allocation: { requestIds: ['fb-transient-' + i], reason: 'outcome absorbed' } });
    // Final bootstrap-frame fallbacks: counted separately.
    events.push({ kind: 'allocation', at: at(210 + i), allocation: { requestIds: ['fb-frame-' + i], reason: i === 0 ? 'A_attn unavailable: first-run frame not defined' : 'Hozo not ready: first-run frame not defined' } });
  }
  // Out-of-window fallbacks and other present-for-human reasons: never fallback candidates.
  for (let i = 0; i < 3; i++) {
    events.push({ kind: 'allocation', at: at(8 * 1440 + i), allocation: { requestIds: ['fb-old-' + i], reason: 'Hozo not ready: judge/prepare not configured' } });
    events.push({ kind: 'allocation', at: at(220 + i), allocation: { requestIds: ['fb-other-' + i], reason: ['policy P-ATTN-02 not confirmed: present for human', 'autonomy below low_risk_decide: present for human', 'calibration hold (self_heal): present for human'][i] } });
  }
  return events;
}

test('read-only friction feed finds unresolved receipts, stuck replies, unreleased held items, and repeated ignores', () => {
  const events = fixture();
  const before = JSON.stringify(events);
  const feed = scanFrictionFeed(events, { now });
  assert.equal(feed.readOnly, true);
  assert.equal(feed.scannedAt, now.toISOString());
  const ids = feed.candidates.map(c => c.id);
  assert.ok(ids.includes('friction:receipt:dsh.approval:submitted'));
  assert.ok(ids.includes('friction:receipt:claude.permission:failed'));
  assert.ok(ids.includes('friction:reply:dsh:accepted'));
  assert.ok(ids.includes('friction:reply:claude:running'));
  assert.ok(ids.includes('friction:held:model_unavailable'));
  assert.ok(ids.includes('friction:ignore:dsh:signal'));
  assert.ok(ids.includes('friction:fallback:attn_unready'));
  assert.ok(ids.includes('friction:fallback:frame_unready'));
  assert.ok(ids.includes('friction:fallback:outcome_unjudged'));
  assert.equal(ids.some(id => id.includes('dsh.question:succeeded')), false, 'latest succeeded resolution is not unresolved');
  assert.equal(ids.some(id => id.includes('dsh:completed')), false, 'completed replies are terminal');
  assert.equal(ids.some(id => id.includes('claude:succeeded')), false);
  assert.equal(ids.some(id => id === 'friction:receipt:dsh.question:failed'), false, 'a later successful retry resolves the earlier failure');
  const failed = feed.candidates.find(c => c.id === 'friction:receipt:claude.permission:failed')!;
  assert.equal(failed.frequency, 1, 'old failures outside the window are excluded');
  assert.equal(failed.kind, 'source_receipt_unresolved');
  assert.ok(failed.attentionCost && failed.risk && failed.minimalVerification.length > 0 && failed.suggestedAction);
  assert.equal(failed.evidence.length <= 5, true);
  const held = feed.candidates.find(c => c.kind === 'held_unreleased')!;
  assert.equal(held.frequency, 1);
  assert.match(held.evidence[0], /held-stuck/);
  assert.equal(held.evidence.some(e => e.includes('held-released')), false);
  assert.equal(held.evidence.some(e => e.includes('held-fresh')), false);
  const ignore = feed.candidates.find(c => c.kind === 'repeated_ignore')!;
  assert.equal(ignore.frequency, 3);
  assert.match(ignore.title, /dsh \/ signal/);
  assert.equal(ignore.evidence.length, 3);
  const fallback = feed.candidates.find(c => c.id === 'friction:fallback:attn_unready')!;
  assert.equal(fallback.kind, 'repeated_fallback');
  assert.equal(fallback.frequency, 7, '3 legacy-form + 4 current-form not-ready allocations in window');
  assert.equal(fallback.evidence.length, 5, 'evidence is bounded while frequency is not');
  assert.equal(fallback.firstAt, at(126));
  assert.equal(fallback.lastAt, at(120));
  assert.match(fallback.title, /Judge\/Prepare 未配置/);
  assert.match(fallback.evidence[0], /fb-unready-0/);
  assert.equal(fallback.evidence.some(e => e.includes('fb-old')), false, 'out-of-window fallbacks are excluded');
  const unjudged = feed.candidates.find(c => c.id === 'friction:fallback:outcome_unjudged')!;
  assert.equal(unjudged.frequency, 3);
  assert.equal(unjudged.evidence.some(e => e.includes('fb-transient')), false, 'superseded pre-judge allocations are not fallbacks');
  const frameUnready = feed.candidates.find(c => c.id === 'friction:fallback:frame_unready')!;
  assert.equal(frameUnready.frequency, 3);
  assert.equal(feed.candidates.some(c => c.evidence.some(e => e.includes('fb-other'))), false, 'other present-for-human reasons are not fallbacks');
  assert.equal(JSON.stringify(events), before, 'scan is pure and read-only');
  assert.equal(scanFrictionFeed(events, { now }).candidates.length, feed.candidates.length, 'repeatable');
});

test('friction feed thresholds and rendering are explicit', () => {
  const events = fixture();
  const someRepeats = scanFrictionFeed(events, { now, minRepeats: 4 });
  assert.equal(someRepeats.candidates.some(c => c.kind === 'repeated_ignore'), false);
  assert.equal(someRepeats.candidates.some(c => c.id === 'friction:fallback:attn_unready'), true, '7 not-ready events exceed 4');
  assert.equal(someRepeats.candidates.some(c => c.id === 'friction:fallback:frame_unready'), false, '3 frame-unready events do not reach 4');
  assert.equal(someRepeats.candidates.some(c => c.id === 'friction:fallback:outcome_unjudged'), false, '3 final unjudged events do not reach 4');
  const noRepeats = scanFrictionFeed(events, { now, minRepeats: 8 });
  assert.equal(noRepeats.candidates.some(c => c.kind === 'repeated_ignore'), false);
  assert.equal(noRepeats.candidates.some(c => c.kind === 'repeated_fallback'), false);
  const boundedEvidence = scanFrictionFeed(events, { now, maxEvidence: 2 });
  const boundedFallback = boundedEvidence.candidates.find(c => c.id === 'friction:fallback:attn_unready')!;
  assert.equal(boundedFallback.frequency, 7);
  assert.equal(boundedFallback.evidence.length, 2);
  const fresh = scanFrictionFeed(events, { now, staleAfterMinutes: 600 });
  assert.equal(fresh.candidates.some(c => c.id === 'friction:receipt:dsh.approval:submitted'), false, 'a 1h-old submitted receipt is below the 10h threshold');
  const narrow = scanFrictionFeed(events, { now, windowDays: 0.5 });
  assert.equal(narrow.candidates.some(c => c.id === 'friction:receipt:claude.permission:failed'), false, '1-day-old failure is outside a 12h window');
  const clean = scanFrictionFeed([], { now });
  assert.deepEqual(clean.candidates, []);
  assert.match(renderFrictionFeed(clean), /0 candidate\(s\)/);
  assert.match(renderFrictionFeed(scanFrictionFeed(events, { now })), /只读候选/);
});

test('writeFrictionFeed persists the derived read-only feed atomically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hozo-friction-write-'));
  const feed = scanFrictionFeed(fixture(), { now });
  const path = join(dir, 'nested', 'state', 'friction-feed.json');
  writeFrictionFeed(feed, path);
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(parsed.readOnly, true);
  assert.equal(parsed.scannedAt, feed.scannedAt);
  assert.deepEqual(parsed.candidates.map((c: any) => c.id), feed.candidates.map(c => c.id));
});
