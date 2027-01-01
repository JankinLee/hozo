import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDozingCatCardBlock, buildDozingCatContextForRequest, selectDozingCatCardsForRequest } from './dozing-cat-context.js';
import { getDozingCatCard } from './dozing-cat-library.js';
import type { AttentionRequest } from '../core/types.js';

const base: AttentionRequest = { id: 'card-r1', source: 'dsh', summary: 'hello world', class: 'signal', priority: 1 };

test('approval requests select the read-only permission constraint card, not whole wiki content', () => {
  const request: AttentionRequest = { ...base, id: 'card-approval', summary: 'Permission approval: allow tool Bash', class: 'decide', sourceRef: { toolName: 'Bash' } };
  const context = buildDozingCatContextForRequest(request);
  assert.deepEqual(context.cards.map(c => c.id), ['dc-agent-permission-system']);
  assert.match(context.block, /\[dc-agent-permission-system\]/);
  assert.match(context.block, /Dozing-cat wiki\/concepts\/agent-permission-system\.md/);
  assert.match(context.block, /summary:/);
  assert.match(context.block, /constraints:/);
  assert.equal(context.block.includes('## Details'), false, 'the card block is a bounded reference, not the full wiki page');
});

test('decision requests select decision-first and unrelated requests get no card block', () => {
  const decision = buildDozingCatContextForRequest({ ...base, summary: '选择方案 A', class: 'decide' });
  assert.deepEqual(decision.cards.map(c => c.id), ['dc-decision-first']);
  assert.match(decision.block, /dc-decision-first/);
  const unrelated = buildDozingCatContextForRequest(base);
  assert.deepEqual(unrelated.cards, []);
  assert.equal(unrelated.block, '');
  const latest = buildDozingCatContextForRequest({ ...base, summary: 'latest status', class: 'signal' });
  assert.deepEqual(latest.cards, [], 'ASCII keywords use boundaries: latest does not match test');
});

test('card selection is deterministic, bounded, and ignores non-whitelisted source fields', () => {
  const request: AttentionRequest = {
    ...base, id: 'card-many', class: 'decide',
    summary: 'Permission approval: allow tool Bash; decision options; automation trigger; deployment schedule; failed test hook',
    sourceRef: { toolName: 'Bash', secret_token: 'sk-must-not-appear', cwd: 'C:/private/path', questions: [{ header: '审批', question: '允许这个工具吗？', detail: 'allow', options: [{ label: '允许', description: 'grant' }, { label: '拒绝' }] }] },
  };
  const first = buildDozingCatContextForRequest(request, 2);
  const second = buildDozingCatContextForRequest(request, 2);
  assert.equal(first.cards.length, 2);
  assert.deepEqual(first.cards.map(c => c.id), second.cards.map(c => c.id), 'selection is deterministic');
  assert.equal(selectDozingCatCardsForRequest(request, 99).length <= 3, true, 'selection is capped');
  assert.equal(first.block.includes('sk-must-not-appear'), false);
  assert.equal(first.block.includes('C:/private/path'), false);
  assert.ok(first.block.length < 2500, 'the block stays bounded');
  const card = getDozingCatCard(first.cards[0].id)!;
  assert.equal(first.block.includes(card.source.path), true, 'each reference keeps its source path');
});

test('card blocks include use/avoid and constraints and stay bounded per card', () => {
  const cards = selectDozingCatCardsForRequest({ ...base, class: 'decide', summary: '选择方案和选项' }, 2);
  assert.ok(cards.length >= 1);
  const block = buildDozingCatCardBlock(cards);
  assert.match(block, /use:/);
  assert.match(block, /avoid:/);
  assert.match(block, /constraints:/);
  assert.equal(block.includes('sk-'), false);
});
