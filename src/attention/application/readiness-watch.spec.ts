import test from 'node:test';
import assert from 'node:assert/strict';
import type { AttentionModelReadiness, AttentionStageReadiness } from '../core/types.js';
import { readinessWatchFailure, readinessWatchNotice, readinessWatchSnapshot } from './readiness-watch.js';

const stage = (name: 'judge' | 'prepare', ready: boolean, reason?: string): AttentionStageReadiness => ({
  stage: name, ready, provider: 'deepseek', modelId: 'deepseek-flash', key: ready, ...(reason ? { reason } : {}),
});
const readyModel: AttentionModelReadiness = { ready: true, judge: stage('judge', true), prepare: stage('prepare', true) };
const unreadyModel: AttentionModelReadiness = {
  ready: false, reason: 'Hozo not ready: judge/prepare not configured',
  judge: stage('judge', false, 'mock provider is not a usable configured LLM'),
  prepare: stage('prepare', true),
};

test('readiness watch snapshot fingerprints real readiness state without keys', () => {
  const ready = readinessWatchSnapshot(readyModel);
  const unready = readinessWatchSnapshot(unreadyModel);
  assert.equal(ready.ready, true);
  assert.equal(unready.ready, false);
  assert.equal(unready.judgeReady, false);
  assert.equal(unready.prepareReady, true);
  assert.notEqual(ready.fingerprint, unready.fingerprint);
  const json = JSON.stringify(unready);
  assert.equal(json.includes('apiKey'), false);
  assert.equal(json.includes('sk-'), false);
  assert.notEqual(readinessWatchSnapshot({ ...readyModel, judge: { ...readyModel.judge, provider: 'openai' } }).fingerprint, ready.fingerprint, 'provider change changes the fingerprint');
  assert.notEqual(readinessWatchSnapshot({ ...readyModel, judge: { ...readyModel.judge, modelId: 'another-model' } }).fingerprint, ready.fingerprint, 'model change changes the fingerprint');
  assert.notEqual(readinessWatchSnapshot({ ...unreadyModel, judge: { ...unreadyModel.judge, reason: 'different reason' } }).fingerprint, unready.fingerprint, 'stage reason change changes the fingerprint');
  assert.equal(readinessWatchSnapshot(readyModel).fingerprint, ready.fingerprint, 'unchanged state keeps the fingerprint');
});

test('readiness watch notices only on transitions and never auto-releases or changes config', () => {
  const ready = readinessWatchSnapshot(readyModel);
  const unready = readinessWatchSnapshot(unreadyModel);
  assert.equal(readinessWatchNotice(undefined, ready), undefined, 'first ready startup is silent');
  const firstWarning = readinessWatchNotice(undefined, unready);
  assert.match(firstWarning ?? '', /A_attn not ready \(judge\)/);
  assert.match(firstWarning ?? '', /no config\/source\/held change performed/);
  assert.equal(readinessWatchNotice({ fingerprint: unready.fingerprint, ready: false }, unready), undefined, 'unchanged state is silent');
  const restored = readinessWatchNotice({ fingerprint: unready.fingerprint, ready: false }, ready);
  assert.match(restored ?? '', /ready restored/);
  assert.match(restored ?? '', /no held requests were auto-released/);
  assert.match(readinessWatchNotice({ fingerprint: ready.fingerprint, ready: true }, unready) ?? '', /not ready/);
});

test('readiness watch treats evaluation failure as not ready and does not leak error detail', () => {
  const failed = readinessWatchFailure(new Error('bad config sk-secret-123'));
  assert.equal(failed.ready, false);
  assert.equal(failed.judgeReady, false);
  assert.equal(failed.fingerprint.includes('sk-secret-123'), false, 'failure fingerprint carries no raw error detail');
  const notice = readinessWatchNotice(undefined, failed) ?? '';
  assert.match(notice, /readiness check failed/);
  assert.equal(notice.includes('sk-secret-123'), false, 'error detail is not echoed into the daemon notice');
  assert.equal(readinessWatchNotice({ fingerprint: failed.fingerprint, ready: false }, failed), undefined);
});
