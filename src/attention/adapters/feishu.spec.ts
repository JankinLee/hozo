import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeFeishuEvent } from './feishu.js';

function env(text: string, partial: Record<string, unknown> = {}): unknown {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      sender: { sender_id: { open_id: 'ou_1' }, sender_type: 'user' },
      message: {
        message_id: 'om_1',
        chat_id: 'oc_1',
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text }),
        create_time: '1700000000000',
        ...partial,
      },
    },
  };
}

test('text message becomes signal', () => {
  const r = normalizeFeishuEvent(env('今天下午同步一下'));
  assert.equal(r?.class, 'signal');
  assert.equal(r?.kind, 'task');
  assert.equal(r?.receivedAt, new Date(1700000000000).toISOString());
});

test('question becomes decide', () => {
  const r = normalizeFeishuEvent(env('这个方案要不要我确认？'));
  assert.equal(r?.class, 'decide');
  assert.equal(r?.priority, 2);
});

test('mentions are stripped', () => {
  const r = normalizeFeishuEvent(env('@_user_1 请确认'));
  assert.equal(r?.summary, '请确认');
  assert.equal(r?.class, 'decide');
});

test('app sender is ignored', () => {
  const e = env('bot card') as any;
  e.event.sender.sender_type = 'app';
  assert.equal(normalizeFeishuEvent(e), null);
});

test('non-text is ignored', () => {
  assert.equal(normalizeFeishuEvent(env('x', { message_type: 'image' })), null);
});
