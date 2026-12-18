import { z } from 'zod';
import type { Allocation, AttentionRequest, Frame, TransformPlan } from './core/types.js';

export const TransformProposalSchema = z.object({
  kind: z.enum(['merge', 'progressive', 'absorb', 'defer']),
  reason: z.string().min(1).max(300),
  withheld: z.array(z.string().max(120)).max(8).default([]),
  disclosure: z.object({
    level: z.enum(['signal', 'summary', 'detail']),
    next: z.enum(['summary', 'detail']).optional(),
  }).optional(),
}).superRefine((value, ctx) => {
  if (value.kind === 'progressive' && (!value.disclosure || value.disclosure.level !== 'signal' || value.disclosure.next !== 'summary')) {
    ctx.addIssue({ code: 'custom', message: 'progressive requires disclosure level=signal and next=summary' });
  }
});

export type TransformProposal = z.infer<typeof TransformProposalSchema>;

export function buildTransformPrompt(request: AttentionRequest, allocation: Allocation, frame: Frame): string {
  return [
    '你是 hozo 的注意力转化器。只输出一个 JSON 对象，不要其他文字。',
    '可用只读工具：frame_context / ledger_similar / pack_summary；需要时先查。',
    '判断这条请求应采用哪一类变换，并说明 withheld：',
    'kind = merge | progressive | absorb | defer。',
    'merge 只在 mergedFrom 非空或 requestIds 数量 > 1 时成立；',
    'absorb 只在 disposition=absorb 时成立；',
    'defer 只在 form=defer 时成立；',
    'progressive 只在 class=signal 且 form=batch 时成立。',
    'JSON 字段：kind, reason, withheld[], disclosure{level,next}（可选）。',
    '请求：' + request.summary,
    'class=' + request.class + ' priority=' + request.priority + ' kind=' + (request.kind ?? 'unknown'),
    'allocation=' + allocation.disposition + '/' + allocation.release + '/' + allocation.form + ' bucket=' + (allocation.bucket ?? '?'),
    'requestIds=' + allocation.requestIds.join(',') + ' mergedFrom=' + allocation.mergedFrom.join(','),
    'frame=' + frame.domain + '@' + frame.version,
  ].join('\n');
}

export function planTransform(request: AttentionRequest, allocation: Allocation): TransformPlan | null {
  if (allocation.mergedFrom.length > 0 || allocation.requestIds.length > 1) {
    return { kind: 'merge', source: 'rule', reason: 'N:1 同一决定', withheld: [], mergedFrom: [...allocation.mergedFrom] };
  }
  if (allocation.disposition === 'reject') return null;
  if (allocation.disposition === 'absorb') {
    return { kind: 'absorb', source: 'rule', reason: allocation.reason, withheld: [] };
  }
  if (allocation.form === 'defer') {
    return { kind: 'defer', source: 'rule', reason: allocation.reason, withheld: [], windowId: allocation.windowId };
  }
  if (request.class === 'signal' && allocation.form === 'batch') {
    return {
      kind: 'progressive',
      source: 'rule',
      reason: '信号先出现；摘要/细节按需展开',
      withheld: ['摘要', '细节', '依据'],
      disclosure: { level: 'signal', withheld: ['摘要', '细节', '依据'], next: 'summary' },
    };
  }
  return null;
}

export function assertTransformProposal(proposal: TransformProposal, request: AttentionRequest, allocation: Allocation): void {
  if (allocation.disposition === 'reject') throw new Error('no transform for reject allocation');
  if (proposal.kind === 'merge' && allocation.mergedFrom.length === 0 && allocation.requestIds.length < 2) throw new Error('merge without merged request');
  if (proposal.kind === 'absorb' && allocation.disposition !== 'absorb') throw new Error('absorb against allocation');
  if (proposal.kind === 'defer' && allocation.form !== 'defer') throw new Error('defer against allocation');
  if (proposal.kind === 'progressive' && (request.class !== 'signal' || allocation.form !== 'batch' || allocation.disposition !== 'accept' || allocation.mergedFrom.length > 0 || allocation.requestIds.length > 1)) throw new Error('progressive against request/allocation');
}
