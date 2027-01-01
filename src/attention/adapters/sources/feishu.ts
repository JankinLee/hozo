import type { AttentionRequest } from '../../core/types.js';

export interface FeishuEnvelope {
  header?: { event_type?: string };
  event?: {
    sender?: { sender_id?: { open_id?: string }; sender_type?: string };
    message?: {
      message_id?: string;
      chat_id?: string;
      chat_type?: string;
      message_type?: string;
      content?: string;
      create_time?: string;
      thread_id?: string;
    };
  };
}

function textFromContent(content: unknown): string {
  if (typeof content !== 'string') return '';
  try {
    const parsed = JSON.parse(content) as { text?: unknown };
    return typeof parsed.text === 'string' ? parsed.text : '';
  } catch {
    return content;
  }
}

function stripMentions(text: string): string {
  return text.replace(/@_user_\d+/g, ' ').replace(/\s+/g, ' ').trim();
}

const ASK_RE = /(请确认|需要你(拍板|确认|决定)|请你(确认|批准|选择|决定)|等你回复|回我一句|是否同意|是否采用|要不要我)/;

export function normalizeFeishuEvent(input: unknown): AttentionRequest | null {
  if (!input || typeof input !== 'object') return null;
  const env = input as FeishuEnvelope;
  const event = env.event;
  if (!event) return null;

  const senderType = event.sender?.sender_type;
  if (senderType === 'app') return null;

  const message = event.message;
  if (!message || !message.message_id) return null;
  if (message.message_type && message.message_type !== 'text') return null;

  const text = stripMentions(textFromContent(message.content));
  if (!text) return null;

  const question = /[？?]\s*$/.test(text) || ASK_RE.test(text);
  const created = Number(message.create_time);
  const receivedAt = Number.isFinite(created) && created > 0 ? new Date(created).toISOString() : new Date().toISOString();

  return {
    id: 'feishu:' + message.message_id,
    source: 'feishu',
    summary: text.slice(0, 400),
    class: question ? 'decide' : 'signal',
    priority: question ? 2 : 1,
    kind: question ? 'decision' : 'task',
    receivedAt,
    evidenceRefs: ['feishu:' + (message.chat_id ?? 'unknown') + ':' + message.message_id],
    provenance: 'agent_request',
  };
}
