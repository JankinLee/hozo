import type { AttentionRequest, Frame } from './types.js';

export type EscapeType = 'decision' | 'task' | 'verification' | 'analysis' | 'status' | 'attribution' | 'boundary';

export interface EscapeHit {
  type: EscapeType;
  reason: string;
}

const TASK_RE = /截图|点击|填表|下载|登录|复制|粘贴|打开页面|执行命令/;
const VERIFY_RE = /验证|核对|检查|测试通过|确认一下/;
const DECISION_RE = /是否|确认|待批|请批准|要不要/;
const LONG_TEXT = 200;

export function detectEscapes(request: AttentionRequest, frame: Frame): EscapeHit[] {
  // E1 live source-action approvals are executable decisions, not pseudo-attention text to triage.
  // Their capability/outcome path is authoritative; do not reclassify (e.g. long reason → analysis escape).
  if (request.sourceRef && typeof request.sourceRef.approvalRequestId === 'string') return [];
  const lowerSummary = request.summary.toLowerCase();
  if (frame.never.some(item => item.length > 0 && lowerSummary.includes(item.toLowerCase()))) return [];
  if (frame.outOfScope.some(item => item.length > 0 && lowerSummary.includes(item.toLowerCase()))) return [];

  if (request.provenance === 'agent_output') return [];
  if (request.class === 'outcome' && request.kind !== 'error') return [];

  const hits: EscapeHit[] = [];
  const text = request.summary ?? '';

  if (request.kind === 'task' || /^(帮我|请你|请|麻烦|需要你).{0,12}(截图|点击|填表|下载|登录|执行)/.test(text)) {
    hits.push({ type: 'task', reason: '任务型请求：先走执行阶梯（自执 → 委派 → 人工写原因）' });
  }
  if (request.class === 'decide' && request.priority <= 1 && DECISION_RE.test(text)) {
    hits.push({ type: 'decision', reason: '低优先级决策请示：先按 M10 检查依据是否充分' });
  }
  if ((request.class === 'decide' || request.kind === 'decision') && /请(你)?(验证|确认|核对)|需要你(验证|确认)|请人工确认|帮我(验证|确认)/.test(text) && !request.oracle) {
    hits.push({ type: 'verification', reason: '要求人验证，但未声明可自动验证的 oracle' });
  }
  if (!request.grounds && text.length > LONG_TEXT && (request.class === 'decide' || request.kind === 'decision')) {
    hits.push({ type: 'analysis', reason: '长文本但无 grounds：可能在倾倒原始信息' });
  }
  if (request.kind === 'status' || /(状态|进度)\s*更新|进度\s*\d+\s*%|每\s*\d+\s*(分钟|小时|天).{0,8}(同步|更新|播报)/.test(text)) {
    hits.push({ type: 'status', reason: '状态同步型请求：无需关注，不单独打扰' });
  }
  if (request.kind === 'error' && !request.rootCause) {
    hits.push({ type: 'attribution', reason: '错误无根因 / 下一动作' });
  }
  if (request.irreversible && (!request.scope || request.scope.length === 0)) {
    hits.push({ type: 'boundary', reason: '不可逆但未声明作用域' });
  }
  return hits;
}

// Detection is audit-only. Disposition changes must come from the Judge,
// confirmed policies and human hard boundaries, never from phrase matches.
