import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimRequestSourceTexts, normalizeClaimAssessment } from './claim-assessment.js';

const req = {
  id: 'dsh:s1:turn_end:1',
  summary: '已完成并测试通过',
  evidenceText: '完整日志：测试全部通过，12/12',
  evidenceRefs: ['dsh:s1:1'],
};
const alias = { id: 'alias-1', summary: '子任务', evidenceText: '子证据：构建成功' };

test('evidence-backed claim bases require verbatim excerpts from request-provided source text', () => {
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试全部通过'], note: '日志佐证' }, [req]),
    { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试全部通过'], note: '日志佐证' },
  );
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['构建成功'] }, [req, alias]),
    { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['构建成功'] },
    'merged unit source texts may verify an excerpt from a member request',
  );
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'contradicted', evidenceRefs: ['测试未通过'] }, [req]),
    { asserted: 'completed', basis: 'source_assertion' },
    'non-existent quote downgrades to source_assertion',
  );
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['dsh:s1:1'], note: '伪造' }, [req]),
    { asserted: 'completed', basis: 'source_assertion' },
    'pointer/evidence id or fabricated string is not evidence and clears note',
  );
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试通过', 'dsh:s1:1'], note: '混合' }, [req]),
    { asserted: 'completed', basis: 'source_assertion' },
    'one invalid ref fails closed for the whole evidence-backed claim',
  );
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'contradicted' }, [req]),
    { asserted: 'completed', basis: 'source_assertion' },
    'missing refs downgrades',
  );
  const idReq = { id: 'r-id-in-summary', summary: 'r-id-in-summary 已完成' };
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['r-id-in-summary'] }, [idReq]),
    { asserted: 'completed', basis: 'source_assertion' },
    'request ids are never evidence even when they appear in the summary',
  );
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['已完成'] }, [idReq]),
    { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['已完成'] },
    'real excerpt from summary works',
  );
});

test('claim validation keeps source_assertion note audit-only and fails closed on bad shapes/bounds/unknown keys', () => {
  assert.deepEqual(
    normalizeClaimAssessment({ asserted: 'status_only', basis: 'source_assertion', evidenceRefs: ['dsh:s1:1'], note: '只报告状态' }, [req]),
    { asserted: 'status_only', basis: 'source_assertion', note: '只报告状态' },
  );
  const bads: unknown[] = [
    null, [], 'x',
    { asserted: 'done', basis: 'source_assertion' },
    { asserted: 'completed', basis: 'verified' },
    { asserted: 'completed' },
    { basis: 'source_assertion' },
    { asserted: 'completed', basis: 'source_assertion', extra: true },
    { asserted: 'completed', basis: 'context_evidence', evidenceRefs: ['测试通过'], extra: true },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: 'x' },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: [''] },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: ['   '] },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: ['x'.repeat(301)] },
    { asserted: 'completed', basis: 'source_assertion', evidenceRefs: Array.from({ length: 9 }, (_, i) => 'r' + i) },
    { asserted: 'completed', basis: 'source_assertion', note: 'x'.repeat(301) },
    { asserted: 'completed', basis: 'source_assertion', note: 123 },
  ];
  for (const bad of bads) assert.equal(normalizeClaimAssessment(bad, [req]), undefined, JSON.stringify(bad));
  assert.deepEqual(claimRequestSourceTexts(req), ['完整日志：测试全部通过，12/12', '已完成并测试通过']);
  assert.deepEqual(claimRequestSourceTexts(undefined), []);
});
