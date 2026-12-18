# Hozo Record Model v0.1

> 状态：draft 0.1 · 2026-11-23  
> 目的：修正 Distinction / Decision / Log 的类别混淆；先定文档，代码迁移另行进行。  
> 权威：本文件定义 hozo 的三层记录模型；复用的 前序系统 字段以 `docs/YUANZHI-RECORD-MAP.md` 为准。  
> 运行时层（五个 scope、ActiveFrame、FrameDiff、re-anchor）见 `docs/FRAME-AND-DIFF.md`。  
> 相关：`docs/CHARTER.md`、`docs/CHRONICLE.md`、`docs/DISTINCTION-LEDGER.md`、`docs/YUANZHI-RECORD-MAP.md`、`docs/FRAME-AND-DIFF.md`

---

## 0. 为什么要有这份文档

之前的 `0001`–`0004` 把三种东西混在同一个 `Distinction` 对象里：

- `0001`：主体是 Distinction（定位切分），但混入 `alternatives: A/B/C/D`（Decision）。
- `0002`：混了两条 Distinction（加减法/成熟化的路线修正；项目 vs 内核，后者后被“Hozo 是整体项目/无 core”取代）和一条 Decision（原地演化 vs 新 repo）。
- `0003` / `0004`：本质是 Decision + Log（改名、删别名、批量替换），不是 Distinction。

根因是 schema：`alternative` / `outcome` / `downstream` 是 Decision/Log 字段，却被放进了 Distinction。

本文件把三层分开，并规定：

> **Distinction 是"世界怎么被切开"；Decision 是"在切开的空间里选了什么"；Log 是"实际发生了什么"。**

---

## 1. 三层与链路

```
Source / Chronicle（对话、探索、张力、来源）
  → Distinction（切分：before → cut → new space / negative space）
    → Decision（选择：alternatives → chosen → expected/actual）
      → Log（事实：actor / action / refs）
        → Outcome（证据）
```

| 层 | 回答 | 产出 | 时间性 | 可修订 |
|---|---|---|---|---|
| **Distinction** | 世界怎么被切开？ | cut | append-only DAG | 新节点 + lineage |
| **Decision** | 在切开的空间里选了什么？ | choice | 事件；可 closed | 新 Decision + revisionOf |
| **Log** | 实际发生了什么？ | fact | append-only | 不修订 |

---

## 2. Distinction

### 2.1 定位

Distinction 是 **hozo-local proto-object**，归属 **Context Engineering**（不是独立内核）：

- **实验位置**：`experiments/distinction/lib/`；成熟后归入 `src/context/`，不新增 `src/core/`。
- **不是** 前序系统 的既有对象类型（v0.6 对象模型没有 Distinction）。
- **最接近** `synthesis claim` + `page`；但 Distinction 不是真值断言，不能直接当 claim。
- **不写入** 前序系统 对象模型；Hozo-0 阶段只在 hozo 内使用。
- 如果实验证明有效，再向 前序系统 的 `cognitive-object-model` owner 提案，作为新对象类型加入。

### 2.2 Schema

```ts
interface Distinction {
  id: string;                       // content hash
  scope?: 'self' | 'task' | 'user' | 'runtime' | 'domain' | 'method'; // 可选：由 distinctions/<scope>/ 目录派生；若存在必须与路径一致
  parentIds: string[];              // DAG
  createdAt: string;
  sourceRefs: string[];             // Chronicle anchors
  contextCapsule?: ContextCapsule;

  before: string;                   // 切之前的无差别场
  separates: Array<{ left: string; right: string }>; // 把什么和什么分开
  inside: string[];                 // 切分后"在里面"的
  outside: string[];                // 被排除的
  foreground: string[];             // 被注意的
  background: string[];             // 保留但不注意的
  named: string[];                  // 被命名的
  unnamed: string[];                // 未被言说/未知的

  newSpace: string[];               // 切开后新出现的东西
  negativeSpace: string[];          // 切开后仍不可见/不可名
  otherCuts: string[];              // 其他切法（不是 Decision 的 alternatives）

  fidelity: {
    checks: string[];               // 怎么知道切分/ oracle 忠实于意图
    doesNotMeasure: string[];       // 明确写出测不到什么
    evidenceRefs: string[];         // 证据信封指针
  };

  provenance: { origin: string; version: string; ref: string | null };
  freshness?: { asOf: string; ttl?: number | null };
  visibility?: 'global' | 'run' | 'lineage' | 'instance';
  stability?: 'static' | 'lineage' | 'instance' | 'turn-append' | 'turn-volatile';

  status: 'proposed' | 'accepted' | 'contested' | 'retired';
  decisionIds?: string[];           // 由它使能的 Decision
  eventIds?: string[];              // 相关 Log
}
```

### 2.3 规则

1. **没有 `alternatives` / `outcome` / `downstream`。** 那些是 Decision/Log 的字段。
2. **负空间是一等公民**：`outside / background / unnamed / negativeSpace / doesNotMeasure` 不可为空缺省。
3. **`otherCuts` 不是选项**：它是"其他切法"，不是 Decision 的 alternatives。
4. **trust 不作者设**：Distinction 只记录 `fidelity` 与 `provenance`；可信度由 evidence/trust 推导。
5. **status 是切分的生命周期**：`proposed / accepted / contested / retired`；不是 Decision 的 outcome。
6. **Decision/Log 通过 id 引用**，不内联。
7. **scope 先由文件系统命名空间表达**：`distinctions/<scope>/`；schema 中可选/派生，若写了必须与路径一致；不同 scope 的链隔离，跨 scope 引用显式。布局见 `distinctions/README.md`。
8. **ActiveFrame 是指针向量，不是对象**：每个 scope 一个指针；消费的是向量，不是整条链。见 `docs/FRAME-AND-DIFF.md`。

### 2.4 导出映射（到 前序系统）

| hozo | 前序系统 | 说明 |
|---|---|---|
| Distinction 叙事 | `page`（concept/synthesis） | 切分的叙事容器 |
| Distinction 断言 | `synthesis claim` | 可判真假的那部分；非真值部分留在 page |
| Distinction 证据 | `evidence` envelope | `kind=observation/behavior/human-adjudication` |
| Distinction 生命周期 | 复用 `lifecycle` 子集 | `proposed/active/stale/retired` 映射 |

**不要**把 Distinction 直接塞进 `decision_event`；那会把"切分"降成"选择"。

---

## 3. Decision

### 3.1 定位

Decision **直接复用 前序系统 的 `decision_event`**：

- 它是**事件**，不是 claim，也不是 evidence。
- 它记录决策点：alternatives / chosen / excluded / expected / outcome / coverage。
- **`decisions.jsonl` 是它的派生投影**，不是权威。
- 决策源：模型（clue）、运行时（锚点）、透镜（审计）；Emitter 是唯一写者。

### 3.2 Schema

```ts
interface Decision {
  id: string;                       // decisionId
  distinctionId: string;            // hozo extension：使选项可见的切分
  sessionId?: string;
  runId?: string;
  roundId?: number;
  parentDecisionId?: string;

  pointType: 'plan' | 'tool_choice' | 'retrieval' | 'gate' | 'settle' | 'interrupt' | 'integrate';
  declaredAt: string;
  closedAt?: string;

  alternatives: {
    status: 'enumerated' | 'latent' | 'unknown';
    items: Array<{ id: string; source: string }>;
  };
  chosen: { id: string; reasonCode: string };
  excluded: Array<{ id: string; reasonCode: string }>;
  experiences?: Array<{
    experienceId: string;
    version: string;
    proofMode: string;
    stage: 'candidate' | 'inPrompt' | 'cited' | 'adopted' | 'rejected';
    rank?: number;
    reasonCode?: string;
  }>;
  distinctions?: Array<{
    distinctionId: string;
    version: string;
    stage: 'candidate' | 'inPrompt' | 'cited' | 'adopted' | 'rejected';
    diffId?: string;
    rank?: number;
    reasonCode?: string;
  }>;
  changedDecision?: boolean;        // 反事实：没有该 Distinction，决策是否不同
  expected: Array<{ eventType: string; withinMs: number; probeRef?: string }>;
  outcome: {
    status: 'succeeded' | 'failed' | 'aborted' | 'undetermined';
    probeRef?: string;
    observedDigest?: string;
  };
  coverage: 'declared' | 'boundary-derived' | 'unobserved';
  evidenceAuthority?: 'L1' | 'L2' | 'L3' | 'L4' | 'L5';
  evidenceRefs: string[];

  source?: 'model' | 'runtime' | 'lens' | 'daemon' | 'human';
  confidence?: number;              // 模型声明默认 clue；不是 trust
  revisionOf?: string[];
  status: 'proposed' | 'accepted' | 'rejected' | 'reversed';
}
```

### 3.3 规则

1. **Decision 必须引用一个 Distinction。** 没有切分的决策是隐含切分；应补 Distinction 或标 `implicit`。
2. **不是所有动作都是 Decision。** tool call、message、artifact 是 Log；只在决策点记录 Decision。
3. **允许 `no_decisions` / `partial`**；不制造仪式性决策。
4. **`alternatives.status = latent`** 时不得伪造候选集；因果结论降为 `undetermined`。
5. **`coverage = unobserved` 是数据**；不得把"没观测到"写成"没有发生"。
6. **模型自报不是事实**；带 `source/confidence`，默认 `clue`。
7. **Decision 不是 evidence**；evidence 记录可以引用它，action claim 由 Capture 作者化。

---

## 4. Log

### 4.1 定位

Log 复用 前序系统 的 **event / Recorder 事实面**：

- 记录"实际发生了什么"：tool call/result、message、artifact、usage、approval 动作、gate 结果、context assembly。
- **不是 Decision**：没有 alternatives/chosen。
- **不是 Distinction**：没有 cut/newSpace/negativeSpace。
- append-only；不修订。

### 4.2 Schema

```ts
interface LogEvent {
  eventId: string;
  runId?: string;
  sessionId?: string;
  actor: 'human' | 'agent' | 'subagent' | 'system' | 'tool';
  kind:
    | 'turn' | 'message' | 'tool_call' | 'tool_result' | 'artifact'
    | 'usage' | 'approval_action' | 'gate_result' | 'context_assembly'
    | 'note' | 'source' | 'tension' | 'reframe';
  summary: string;
  refs: string[];                   // paths, URLs, blob refs, ids
  payloadRef?: string;              // blob pointer for large payload
  timestamp: string;
  decisionId?: string;
  distinctionId?: string;
}
```

### 4.3 规则

1. **Log 不替代 Decision/Distinction**；它只记录事实。
2. **大 payload 走 blob 指针**；`summary` 是索引，不是替代。
3. **人审是两条记录**：动作事实（Log）+ 判断（Decision/Emitter），用 `decisionRef` 关联。
4. **Recorder / Emitter 两平面**：事实面一个写者，判断/决策面一个写者；不混在同一 recordType。
5. **日志不静默**：失败、超时、拒绝、跳过都要记录；`skipped` 也是记录。

### 4.4 运行时投影（不是对象）

- **ActiveFrame**：每个 scope 一个指针 + `phase` + `omitted` + `pointerHistory`；读取面，不是对象。
- **FrameDiff**：一次比较的 Log/Evidence 记录；不是 Distinction，也不是 Decision。
- **采纳/拒绝/重切**：Decision；**指针变化**：Log；**新框架**：Distinction（re-cut）。

详见 `docs/FRAME-AND-DIFF.md`。

---

## 5. Provenance / Trust

### 5.1 结构化 provenance

```ts
provenance: { origin: string; version: string; ref: string | null }
freshness:  { asOf: string; ttl?: number | null; indexVersion?: string }
visibility: 'global' | 'run' | 'lineage' | 'instance'
stability:  'static' | 'lineage' | 'instance' | 'turn-append' | 'turn-volatile'
```

不要用 `provenance: string[]`；不要用作者自设的 `trust`。

### 5.2 三维

| 概念 | 取值 |
|---|---|
| **proofMode** | `decision / behavior / compiled / unassigned` |
| **evidenceStatus** | `pending / proven / failed / undetermined` |
| **trust** | `state / clue / excluded` |

```
trust = state    iff evidenceStatus = proven
                    ∧ fresh ∧ applicable ∧ 无未决冲突
trust = excluded iff evidenceStatus = failed ∨ lifecycle = retired
trust = clue     其余
```

规则：

- 读侧只能降级，不能升级。
- 无证不 `state`。
- 未声明信任即最低（`clue`）。
- 压缩产物 trust ≤ 来源 trust。
- 作者只给 `confidence`，不给 `trust`。

### 5.3 证据信封

```text
evidence {
  kind: "decision|behavior|compiled|human-adjudication|trigger-match|observation",
  ref, stage, observedAt, verifier, evidenceAuthority, note?
}
```

### 5.4 准入

- **可推导的不记**：代码 / git / 文档路径 / 配置不产生 Distinction。
- **不确定不弃**：判不了就记 `proposed + clue`，不得静默丢弃。
- **选择策略**：只记录改变 action / success / scope、有争议、不可逆/高成本、oracle 保真度不确定、被重切过、产出可复用经验的切分。

---

## 6. Candidate / ContextCapsule

ContextCapsule 不是对象；它是 **Candidate + Assembly 投影**。

每个候选必须回答五问：

| 问 | 作用 |
|---|---|
| 必要性 | 准入 |
| 信任 | 调解 |
| 时效 | 准入 |
| 可见性 | 准入 |
| 稳定度 | 定位 |

装配输出必须包含：

```ts
{
  sections: Array<{ id; kind; trust; stability; position; tokens; status }>;
  omitted: Array<{ id; reason: 'not_needed'|'expired'|'not_admitted'|'over_budget'|'source_unavailable'|'source_empty' }>;
  boundary: { at: number; prefixHash: string };
  budget: { total; used; byKind };
  snapshot: string;
  prefixIdentity: string;
}
```

**`sections` 是内容，`omitted` 是"为什么没有"；两者缺一，装配不可解释。**
**必选缺失 = 整轮失败，不降级。**

---

## 7. Capture / 选择

Distinction 的写入也遵循 Capture 的纪律：

- L0 确定性：归一、去重、打包、证据索引、准入前置。
- L1 LLM：唯一作者；给不出 refs → `origin=inference`、`proofMode=unassigned`。
- L2 系统：状态初值；不设 trust。

每次选择产出 `capture decision record`：

```ts
{
  spanId: string;
  eventIds: string[];
  action: 'claimed' | 'skipped' | 'partial';
  reasonCode: 'decision'|'observation'|'synthesis'|'derivable'|'duplicate'|'budget'|'manual'|'out-of-scope';
  distinctionIds?: string[];
  carrier: 'distinction' | 'decision' | 'log';
  model: string;
  at: number;
}
```

`skipped` 也是记录；否则"该记的漏了"无从查。

---

## 8. 不变量

| # | 不变量 |
|---|---|
| **R1** | Decision 必须引用至少一个 Distinction；孤立 Decision = 隐含切分，需补 |
| **R2** | Log 必须引用 Decision 或 Distinction；孤立动作 = 隐含决策，需补 |
| **R3** | Distinction 没有 `alternatives / outcome / downstream` |
| **R4** | Decision 没有 `cut / newSpace / negativeSpace` |
| **R5** | Log 没有 `cut / alternatives` |
| **R6** | Distinction 修订 = 新 Distinction + `lineage`；Decision 反转 = 新 Decision + `revisionOf`；Log 只追加 |
| **R7** | trust 只降不升；无证不 `state`；压缩 trust ≤ 来源 |
| **R8** | `coverage = unobserved` 是数据，不是 `clean` |
| **R9** | 一个语义只有一个写者；投影不是权威 |
| **R10** | 新对象类型先提案，再改对象模型；不在 hozo 偷偷长第四套本体 |
| **R11** | ActiveFrame 每个 scope 最多一条 active path；指针变化必须留 Log |
| **R12** | FrameDiff 是 Log/Evidence；adopt/reject/re-cut 是 Decision |
| **R13** | 消费需要 `stage=adopted` + `changedDecision`；`cited` 不算 |
| **R14** | diff 必须比较负空间（outside / unnamed / negativeSpace / doesNotMeasure） |

### 8.1 Policy 层（未决）

Policy 是**规范层**（应当怎么做），不是描述层（Distinction：世界怎么被切开），也不是事件层（Decision：选了什么）。三者不能复用：

- Distinction：事件式、append-only；
- Policy：常驻、版本化、有 scope / 例外 / 复查；
- Decision：事件，可 closed。

**关系**：Policy 引用 Distinction/Decision 作为 `rationaleRefs`（为什么这样定），并为某类情境选择切分（哪条 Distinction 适用）；但它本身不是其中之一。

**选项**：

- **A**：Policy 作为第四种记录对象（生命周期 + 审计）；
- **B**：Policy 作为 Decision 子类型（不推荐：Decision 是事件，Policy 是常驻）；
- **C**：Policy 作为 YAML 库 + `rationaleRefs`（当前采用，P0–P2）。

当“策略变更需要与 Decision 同级审计”成为真实需求时，从 C 升 A；不升 B。

---

## 9. 现有记录的迁移

| 旧记录（legacy） | 原类型 | 新记录 |
|---|---|---|
| `0001-first-distinction` | 混合 Distinction + Decision | `distinctions/self/genesis/0001-hozo-positioning.json` + `decisions/self/0001-choose-durable-distinction-runtime.json` |
| `0002-correction...` | 混合两条 Distinction + 一条 Decision | `distinctions/method/0002-assets-are-reclassifiable.json` + `distinctions/self/0004-hozo-is-whole-project.json`（取代 D3 的“独立 core”切分）+ `decisions/self/0002-in-place-evolution.json` |
| `0003-rename-to-hozo` | 旧 Distinction 形状，实际 Decision + Log | `decisions/self/0003-rename-project-to-hozo.json` |
| `0004-complete-rename` | 同上 | `decisions/self/0004-complete-rename.json`（`revisionOf` 0003） |
| 新增 | 元切分（待记录） | D4 `distinction-vs-decision-vs-log` |

**迁移原则**：旧记录保留在 `distinctions/legacy/` 与 `decisions/legacy/` 作为审计/回放，不参与新链；新记录按 scope 目录进入本文件定义的 schema。legacy = 不合规 / 废弃 / 反证，不是 scope，也不是“scope 未定”的停车场。

---

## 10. Hozo-0 最小子集

**做：**

- Distinction：`before / separates / inside / outside / foreground / background / named / unnamed / newSpace / negativeSpace / fidelity / status`
- Decision：`distinctionId / alternatives / chosen / excluded / expected / outcome / coverage / source`
- Log：`eventId / kind / actor / refs / timestamp / decisionId? / distinctionId?`
- Evidence：`kind / ref / stage / observedAt / verifier`
- Candidate：五问 + `omitted`
- Capture decision record（含 skipped）
- Trust：`proofMode × evidenceStatus → trust`
- **ActiveFrame**：self / task / runtime 三个 scope
- **FrameDiff**：结构化集合 diff + compatibility + recommendedAction
- **Decision.distinctions[]**：candidate/inPrompt/cited/adopted/rejected + `changedDecision`

**不做：**

- D2 的 run/instance/queue/lease/fencing/blob/archive 全套。
- Experience 飞轮：探针、编译、变异验证、dormant 生命周期。
- 完整 rule registry + 六视角 lens。
- 33 篇规格 / 56 张票 / 每轮强制审计。
- WorldStateProvider / 完整 Assembly 六步。

---

## 11. 开放问题

1. **Distinction 是否应成为 前序系统 的新对象类型？** 现在保持 hozo-local proto-object；Hozo-0 成功后再提案。
2. **Distinction 如何导出为 synthesis claim + page？** 哪些字段进 claim，哪些进 page？
3. **如何测量 distinction 质量/保真度？** 除了下游结果，还有什么信号？
4. **如何避免过度记录？** 选择策略需要实验数据。
5. **如何跨 Agent 共享分别历史而不造新真值源？** anchors + capsule，还是新的协议？
6. **Decision 的 `distinctionId` 是 hozo extension 还是 前序系统 字段？** 现在作为 hozo extension；若 前序系统 采纳，再改对象模型。
7. **Log 与 Chronicle 的关系？** Chronicle 是源史/Log 的编译视图；Log 是事实面；两者不能混为 Decision。
8. **最小 Decision 字段集是什么？** Hozo-0 是否可以省掉 `experiences/evidenceAuthority`？
9. **五个 scope 是否各自有独立 baseline？** task/user/domain 的 baseline 如何隔离？
10. **FrameDiff 的 compatibility 是否足够？** 是否需要更细的语义分类？
11. **diff 的 precision/recall 如何测？** 不依赖 LLM judge 的确定性判据是什么？

---

## 12. 一句话

> **Distinction 是切分，Decision 是选择，Log 是事实。**  
> **Decision / Log / Trust / Evidence / Candidate 直接接 前序系统；只有 Distinction 是 hozo 要造的新东西。**
