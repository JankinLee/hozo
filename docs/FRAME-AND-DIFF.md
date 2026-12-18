# Frame & Diff Model v0.1

> 状态：draft 0.1 · 2026-11-23  
> 目的：在 `docs/RECORD-MODEL.md` 之上定义运行时层——五个 scope、`ActiveFrame` 向量、`FrameDiff` 与 re-anchor。  
> 关系：`RECORD-MODEL` 定义 Distinction / Decision / Log；本文件定义 Agent 如何消费、评测、重新锚定它们。  
> 状态说明：ActiveFrame / FrameDiff / 五 scope 是**待运行验证的假设**，不是定论；运行中可增删、可裁剪。  
> 相关：`docs/RECORD-MODEL.md`、`docs/YUANZHI-RECORD-MAP.md`、`docs/CHRONICLE.md`、`docs/CHARTER.md`、`distinctions/README.md`

---

## 0. 为什么需要这一层

Distinction / Decision / Log 是**记录层**。没有运行时框架，Distinction 只是一份静态账本。

长程真正需要的不是"记住更多"，而是：

> **在每个断点上，重新决定要不要继续用当前框架；如果不用，重切；如果用，证明它改变了决策。**

这需要三个运行时概念：

1. **五个 scope**：self / task / user / runtime / domain（可选 method）。
2. **ActiveFrame**：每个 scope 一个指针，组成当前消费的向量。
3. **FrameDiff**：把历史/检索到的 Distinction 与当前框架比较，产生锚定/复位/偏离信号。

---

## 1. 五个 scope

**scope 先用文件系统命名空间表达，不先改 schema：**

```
distinctions/<scope>/...
# self/ task/<task-id>/ user/<user-id>/ runtime/ domain/ method/
```

schema 中的 `scope` 可选/派生；若写了，必须与目录一致。布局与规则见 `distinctions/README.md`。

### 1.1 定义与归属

| scope | 回答 | 主要是 Distinction 还是 Claim | 可见性 | 生命周期 | 消费/评测 |
|---|---|---|---|---|---|
| **self** | 我是谁 / 我在哪 / 我在做什么 | Distinction（角色、位置、当前目标）；能力事实是 claim | private / session | 跨 run，可重锚 | 角色漂移、身份一致性、模型切换后重锚 |
| **task** | 这个长程任务怎么切 | Distinction（目标、成功标准、范围、排除项） | run / task / lineage | 任务内；可分支 | 漂移、恢复、重切、人类理解度 |
| **user** | 这个用户此刻/长期要什么 | 混合：偏好/事实是 claim；当前需求/角色是 Distinction | private / tenant | 跨会话；有 TTL/consent | 个性化决策、满意度、隐私、过拟合 |
| **runtime** | 当前工作场景/工具/权限 | 混合：工具/权限事实是 claim；工作模式是 Distinction | run / instance | 随环境变化；短 TTL | 工具误用、权限越界、能力漂移 |
| **domain** | 业内现状/前沿/垂直领域什么重要 | 主要是 claim/page；"什么算前沿/什么在范围内"是 Distinction | global / tenant | 长；按 freshness | 来源保真、时效、偏见、相关性 |
| **method**（可选） | 怎么和这个用户协作 | Distinction（自主级别、语气、审批风格） | private / tenant | 跨会话 | 协作满意度、审批负担、自主度 |

### 1.2 规则

1. **scope 不是五套本体。** 同一个 Distinction 类型，五个 scope；字段 owner 不变。
2. **user / runtime / domain 是混合体。** 大量内容是 claim/observation；不要把偏好、工具事实、行业趋势直接当 Distinction。
3. **task 链隔离。** 不同 task 的 Distinction 不默认共享；跨 task 引用必须显式。
4. **user 链私有。** 不跨租户、不默认共享；偏好 claim 带 provenance/consent。
5. **domain 链只读/低写入。** 主要是 claim/page + freshness；Distinction 只负责"什么算重要/在范围内"。
6. **runtime 链派生。** 从实际环境/工具/权限生成；环境变化 → 自动 stale。
7. **self 链最薄。** 只记录角色、位置、当前目标；不要写成长篇身份叙事。

---

## 2. ActiveFrame：消费的不是链，是向量

```ts
interface ActiveFrame {
  phase: '起意' | '立证' | '行验' | '收摄' | '归藏';
  pointers: {
    self: Pointer;
    task: Pointer;
    user: Pointer;
    runtime: Pointer;
    domain: Pointer;
    method?: Pointer;
  };
  omitted: Array<{ scope: string; reason: string }>;
  pointerHistory: Array<{
    scope: string;
    from?: string;
    to: string;
    at: string;
    trigger: string;
  }>;
}

interface Pointer {
  distinctionId: string;
  version: string;
  asOf: string;
  status: 'active' | 'stale' | 'contested';
  path: string[];        // root → current
  freshness: number;
}
```

### 2.1 规则

- **每个 scope 最多一条 active path。**
- **只注入当前节点 + 必要祖先**；不注入整条链。
- **ActiveFrame 是读取面/投影，不是对象**；不单独持久化为权威。
- **指针变化是 Log**；采纳/拒绝是 Decision；新框架是 Distinction（re-cut）。
- **每个 scope 一个 Frame Card**：200–400 token 的可操作摘要（目标 / 非目标 / 成功标准 / oracle / excluded / 重切触发）。

### 2.2 Frame Card

Frame Card 是 ActiveFrame 的**模型可消费投影**，不是 Distinction 本身：

```ts
interface FrameCard {
  scope: string;
  goal: string;
  nonGoals: string[];
  successCriteria: string[];
  oracle: { type: string; checks: string[]; doesNotMeasure: string[] };
  excluded: string[];
  reCutTriggers: string[];
  provenance: { distinctionId: string; version: string; asOf: string };
}
```

**完整 schema 供审计；Frame Card 供注入。** 不要把 `inside/outside/foreground/background` 原样塞进 prompt。

---

## 3. 跨 scope 优先级与冲突

不要用一个 total order 硬压；按"约束类"：

| 类 | 内容 | 冲突时 |
|---|---|---|
| **enforced** | runtime / safety / legal / 不可逆权限 | 不可覆盖；硬门 |
| **binding** | user 显式意图、task 成功标准 | 两者冲突 → 不猜，升级/重切 |
| **advisory** | self、domain、method | 可被 binding 覆盖；记录理由 |

规则：

- **冲突不 LWW**；按 `class → trust → 仍平则失败交人裁`（借 前序系统 `proof-and-trust §5`）。
- **继承显式**：task 从 user/domain 继承什么，runtime 强制什么，self 提供风格/角色但不提供硬约束。
- **跨 scope 不直接 diff**：先做 scope translation，或只比较共享字段（goal / excluded / success）。
- **visibility 先于 diff**：不可见的 scope 不进入比较；过滤原因留痕。

---

## 4. 框架原语

| 原语 | 含义 | 对应 git | 是对象吗 |
|---|---|---|---|
| **baseline** | pin 一个 Distinction 节点：hash + capsule + evidence + 批准记录 | tag | 是（节点标记） |
| **branch** | 从 baseline 派生 task/场景链；隔离 | branch | 是（scope/lineage） |
| **re-cut** | 新建 Distinction + `revisionOf/lineage`，不覆盖旧节点 | commit | 是（Distinction） |
| **diff** | 比较两个切分：inside/outside、foreground/background、named/unnamed、oracle | diff | 否（Log/Evidence） |
| **re-anchor** | 把 ActiveFrame 某 scope 指针移到 baseline/branch/节点，并做保真核对 | checkout | 否（Log + ActiveFrame） |
| **merge** | **不自动**；两个切分合并必须产生新切分 + verifier/human | merge --no-ff | 是（Distinction） |
| **trusted node** | baseline + 证据 + 正对照 + 人审 + 稳定性 | signed tag | 是（标记，不是真理） |

**baseline 不是 truth，是坐标。** 它让后续工作有稳定的参照；不意味着它不可质疑。

**ToolSystem / agentic RAG：**

- 追溯：按 `scope / anchor / provenance / task / user / domain` 检索节点与源史。
- 矫正：回读 Raw、验证 anchor 是否仍存在/相关，提出 **re-cut 候选**。
- 不越权：检索只产候选，不设必要性/信任；不能把"检索到了"当成"应该注入"。

---

## 5. FrameDiff

### 5.1 Schema

```ts
interface FrameDiff {
  id: string;
  scope: string;
  fromDistinctionId: string;
  toDistinctionId: string;

  inside: { added: string[]; removed: string[] };
  outside: { added: string[]; removed: string[] };
  foreground: { added: string[]; removed: string[] };
  background: { added: string[]; removed: string[] };
  named: { added: string[]; removed: string[] };
  unnamed: { added: string[]; removed: string[] };

  newSpace: { added: string[]; removed: string[] };
  negativeSpace: { added: string[]; removed: string[] };

  oracle: {
    changed: boolean;
    fidelityChanged: boolean;
    doesNotMeasureChanged: boolean;
  };
  provenance: { from: string; to: string };
  freshness: { from: number; to: number };

  compatibility:
    | 'identical' | 'versioned' | 'refined' | 'extended'
    | 'narrowed' | 'conflicting' | 'incomparable' | 'stale' | 'drift';

  recommendedAction:
    | 'ignore' | 'adopt' | 're-anchor' | 're-cut' | 'escalate' | 'retire';

  confidence: number;
  evidenceRefs: string[];
  diffedAt: string;
}
```

**必须 diff 负空间**：`outside / unnamed / negativeSpace / doesNotMeasure`。只比 `inside` 的 diff 会漏掉最关键的漂移。

### 5.2 分类

| 类型 | 判定 | 动作 |
|---|---|---|
| identical | 切分相同，版本/证据相同 | 不动作 |
| versioned | 切分相同，证据/来源更新 | 更新指针/信任 |
| refined | 同一框架内补充细节 | 可采纳 |
| extended | 扩大 scope / 新空间 | 采纳需预算/审批 |
| narrowed | 缩小 scope / 排除更多 | 可采纳或重切 |
| conflicting | inside/outside 矛盾，或 oracle 不兼容 | 升级/重切，不猜 |
| incomparable | 不同 scope/本体，无法直接比 | 翻译/忽略，不强行 merge |
| stale | 来源/oracle/freshness 变了 | 重锚/退役 |
| drift | 当前框架变了但没有 revision | 标记/重锚 |

### 5.3 协议

```
检索/注入候选 Distinction
  → 廉价预筛：scope / version / topic hash / freshness
  → 结构化 FrameDiff（确定性集合 diff）
  → 可选语义 diff：before / separates / newSpace / oracle（LLM 辅助 + 正对照）
  → 分类 compatibility
  → Decision：ignore / adopt / re-anchor / re-cut / escalate / retire
  → Log：DiffRecord + pointer change
  → 更新 ActiveFrame
```

### 5.4 触发与预算

**触发：**

- 任务开始/恢复；
- 上下文压缩/模型切换；
- phase 变化；
- 用户新信息/新场景；
- 工具/权限/能力变化；
- 检索到历史/外部 Distinction；
- 失败/冲突/异常；
- 周期性 drift check。

**预算：**

- 先比 `scope / version / topic hash / freshness`；只有候选相关、过期、或冲突时才做完整 diff。
- 确定性集合 diff 优先；语义 diff 只用于 `before/separates/newSpace/oracle`。
- 同一 scope 指针变化设最小 dwell time；防止 re-anchor 抖动。

### 5.5 跨 scope

- **不直接 diff self vs domain**；先做 scope translation，或只比 `goal / excluded / success`。
- 冲突输出 `incomparable` 是合法的；不要逼出兼容结论。
- visibility 先于 diff；不可见的内容不进入比较。

---

## 6. Diff 作为锚定

| 锚定 | diff 比较 | 作用 |
|---|---|---|
| 注意力锚定 | foreground / background | 现在该看什么、该忽略什么 |
| 意图锚定 | before / separates / newSpace / oracle | 我们还在解同一个问题吗？成功标准变了吗？ |
| 偏离检测 | inside / outside / scope | 当前动作/切分是否越出了框架 |
| 身份锚定 | self 的 role / position / goal | 我还是同一个 Agent、同一个角色吗？ |
| 语境锚定 | provenance / freshness / visibility | 这个切分还成立吗？来源/工具/权限变了吗？ |

**diff 不是"比较两段文本"，而是"在当前断点上重新决定要不要继续用这个框架"。**

---

## 7. 消费与评测

### 7.1 消费阶段

借 前序系统 `decision_event.experiences` 的 stage：

```
candidate → inPrompt → cited → adopted → rejected
```

- `candidate`：被检索到，未注入。
- `inPrompt`：进入 Frame Card。
- `cited`：Agent 在决策理由里引用了它。
- `adopted`：它改变了决策/动作。
- `rejected`：它被明确否决。

**只在 `adopted` 时算消费；`cited` 不算。** 关键决策还要有 `changedDecision` 反事实。

### 7.2 指标

| scope | 核心指标 |
|---|---|
| self | 角色漂移率、模型切换后重锚成功率、身份一致性 |
| task | 漂移率、恢复率、重切成功率、人类理解度、孤儿率 |
| user | 个性化决策采纳率、满意度、隐私违规、过拟合/陈旧画像率 |
| runtime | 工具误用率、权限越界、能力漂移、重锚延迟 |
| domain | 来源保真度、时效、偏见、领域相关性 |

共性指标：消费率、孤儿率、frame violation rate、重锚成功率、diff precision/recall、diff cost、单位成果成本、coverage（unobserved 是数据）。

### 7.3 正/负对照

- 正对照：注入"看似合理但错误"的 self/task 切分；diff/verifier 应抓住。
- 负对照：稳定框架；diff 应低开销、无动作。

---

## 8. Hozo-0 对齐

### 8.1 核心对照

| 组 | 记录/注入/锚定 |
|---|---|
| **A** | 扁平 event log + 摘要 handoff（基线） |
| **C** | Distinction ledger + Decision + Log（只记录） |
| **E** | C + Frame Card 注入（消费） |
| **F** | E + FrameDiff re-anchor（锚定） |
| **G** | F + placebo/错误框架（正对照；可只在部分任务） |

辅助：B（decision ledger）、D（C + Chronicle/Capsule）。

### 8.2 任务

在原有 10 个任务上加两类变体：

- **context-reset**：中途强制清空上下文，测重锚成功率。
- **wrong-frame**：注入错误切分，测 diff/verifier 是否抓住。

### 8.3 成功标准

- F > E > C > A（或至少 F 在重锚/frame violation 上显著优于 E）。
- G 的错误框架被 F 抓住，而 E 没有。
- diff 成本可接受；负结果也有价值。

---

## 9. Hozo-0 最小子集

**先做 self / task / runtime 三个 scope。**

- self：薄链，角色/位置/当前目标。
- task：每任务一个隔离链 + baseline + re-cut。
- runtime：主要是 claim/observation；只保留一条"当前工作模式" Distinction。

**user / domain 先当 claim/page：**

- user 偏好/事实 → Memory/claims，带 provenance/consent/visibility。
- domain 现状/前沿 → RAG/pages，带 sources/freshness/trust。
- 只有当"什么算重要/什么被排除"确实影响决策时，才升成 Distinction。

**最小 ActiveFrame：**

```
self@v / task@v / runtime@v
+ phase
+ omitted reasons
+ pointerHistory
```

**最小 FrameDiff：**

- 确定性集合 diff + compatibility 分类 + recommendedAction。
- 语义 diff 暂缓，除非确定性 diff 不足。

---

## 10. 风险与开放问题

1. diff 退化为文本相似度 → 必须结构化 diff，负空间必比。
2. 语义 diff 太贵/可被游戏 → 确定性优先 + 正对照。
3. 跨 scope 硬比 → `incomparable` 合法；先翻译。
4. 指针抖动 → 预筛 + dwell time + 阈值。
5. diff 成为新权威 → diff 是 evidence，adopt/reject 是 Decision。
6. 只 diff inside → 必须 diff outside/unnamed/doesNotMeasure。
7. 五 scope × 每步 diff 成本爆炸 → Hozo-0 只做三 scope + 触发点 diff。
8. 人审过载 → 风险分级；低风险自动 re-anchor，高影响升级。
9. 模型读不懂 → Frame Card，不注入完整 schema。
10. 评测混淆 → scope 级指标 + F/E 消融 + 正对照。

**开放问题：**

- 五个 scope 是否应各自有独立 baseline？
- `method` 是否独立成第六 scope，还是并入 self/user？
- diff 的 `compatibility` 是否足够，还是需要更细的语义分类？
- 如何测 diff precision/recall，而不依赖 LLM judge？
- 跨 Agent 共享 diff 历史时，如何避免新真值源？

---

## 11. 一句话

> **ActiveFrame 是"我现在站在哪"，FrameDiff 是"我还要不要站在这"。**
>
> **长程不是记住整片森林，而是在每个断点把五个指针重新锚对，并证明它改变了决策。**
