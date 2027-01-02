# Hozo Attention Charter

> **外部世界负责申请注意力请求，Hozo 负责在注意力预算下最大化人类注意力的价值。**

本文件是 Hozo 的产品宪章：定义 Hozo 代表谁、优化什么、不做什么，以及把请求转化为注意力所用的对象和规则。一页纸速读见 [ALIGNMENT.md](ALIGNMENT.md)，实现见 [ARCHITECTURE.md](ARCHITECTURE.md)，操作见 [USER-GUIDE.md](USER-GUIDE.md)。

## 0. 定位

Hozo（惑作）是一个本地优先的注意力管理产品：管理一个人注意力的总量与结构。

外部世界负责申请注意力请求。Hozo 代表人的注意力利益，在用户声明的注意力预算内，决定哪些请求值得占用注意力、何时、以什么形式，以及如何用更少的注意力转化价值。**被最大化的是人类注意力的价值，不是请求本身的价值，也不是被满足的请求数量。** 请求方自述的紧急、不可逆或预期动作只是输入；Hozo 的判断依据是人的 Frame、窗口、预算、历史后果与来源可信度。低价值请求可以被吸收、打回或延后，而不是被“满足”。

本文用 **A_attn** 指 Hozo 对注意力请求做判断、预备和处置的一侧；**A_hozo** 指 Hozo 自身的自主层级（§11.1）。

| 维度 | 作用对象 | 回答的问题 | 典型动作 |
|---|---|---|---|
| **分配** | 给定的请求集 | 谁获得注意力、何时、多少 | 窗口、桶、优先级、召唤 / 保护 |
| **转化** | 单个请求 | 能不能不占用、或少占用 | 吸收、推进、预解、复用、压缩 |
| **优化** | 规则、请求分布、系统自身 | 怎么让下一轮更好 | 源侧整形、帧重切、阈值与模板、judge 校准、机制退役 |

- **供给侧**：外部 agent / 产品 / 服务，产生“注意力请求”。
- **需求侧**：Hozo 代表**人**，对请求做分配、转化与优化。
- **稀缺资源**：人的注意力。
- **对照**：Magpie 把模型与订阅路由给每个 agent；Hozo 管理人的注意力。

效果链是一条闭环：

```text
外部请求
  → [优化] 源侧整形：低效请求在源头就不发
  → [转化] 吸收 / 推进 / 预解 / 复用 / 压缩
  → [分配] 按声明的窗口投放
  → 人的注意力 → 决策与回报
  → [优化] 复盘：重切帧、调阈值、改模板、退役机制
  ↺
```

**完整注意力回路。** Hozo 不只是请求筛选器：它是用户为外部 Agent/工具提供的**注意力入口与决定出口**——**Source → Hozo（A_attn 判断/预备/分配）→ 用户（若值得用户投入；否则 Hozo 按 Frame 自主/有界处理）→ Hozo → Source**。用户明确选择后，必须经来源的真实回传通道回到需要它的来源，并记录来源回执或如实未确认。只给出推荐或记录「收下（仅本地）」没有把选择送回来源，不算完成回路。各来源当前回传能力与同类缺口见 [注意力回路](DECISION-LOOP.zh-CN.md)（[English](DECISION-LOOP.md)）。

**名字。** Hozo（惑作）出自《亙先》「惑作 / 或作」。市场常重 decision 而轻 distinction；Hozo 从切分开始：**Frame（对外的、人的契约）与 Distinction（对内的、A_attn 的判断与切分记忆）是同一件事的两面**，不把任一面单独抬成口号。

**非排他的注意力投放面。** Hozo 在用户启用并授权的 source 范围内承担分类、打回、自愈、合并、排窗口与交付调度；人也可以随时绕过 Hozo 直接投入注意力。Hozo 不要求 source 禁止直接触达，也不把“唯一窗口 / bypass=0”作为承诺或验收项。非排他不等于降低能力承诺：Hozo 仍要让用户能通过它向各个已启用 source 投放注意力并处理决定，且值得用户投入的决策必须能把用户选择送回来源；source 适配缺口是实现任务，不是收窄能力集或验收范围的理由。

**三条边界：**

1. 任何一维单独拿出来，都会退化成它的一个动作（调度 / 治理 / 压缩）——那不是定位。
2. 分配与转化是逐请求的；只有优化会让“同等投入换到更多价值”复利化。
3. 优化分层：阈值 / 模板 / 排序可自动；帧、窗口、源白名单必须人改。

---

## 1. 边界

| 属于 Hozo | 不属于 Hozo |
|---|---|
| 接收一切**到来的注意力请求** | 运行外部 agent |
| 维护**人的注意力帧**（在意 / 排除 / 延后 / 永不） | 判断外部 agent 的决定是否正确 |
| **判断请求是否值得占用注意力**：含这条请求所体现的判断质量的**局部评估**（充分性 / 重复 / 可自愈 / 可逆） | 把局部评估上升为 agent 的**长期可靠性 / 信用 / 权限**评定 |
| **处置**：接受 / 拒绝 / 打回 / 吸收 | 审计 agent 的历史行为、给 agent 打分 |
| **自愈放行**（信号，不是命令） | 替治理层决定 agent 能否拿到自主 |
| **转化**请求：吸收 / 推进 / 预解 / 复用 / 压缩（边界内可代行） | 替外部 agent 完成它的本职工作 |
| 决定**交付窗口、形式、批量、优先级** | 审计外部 agent 的打断理由（作为对错的裁决） |
| **优化**规则、请求分布与自身成本 | 修改外部 agent 的自主策略 / 权限 |
| 记录人的**接受 / 延后 / 后悔** | 评定外部 agent 的质量 |
| 保证**窗口到来之前**一切就绪 | 验证外部 agent 的产出 |

**推论一：术语。** 外部叫“请求 / 打断”；我方叫“**交付 / 占用 / 延后**”。我们不做打断，我们做分配。

**推论二：自述不可信。** 请求方会自称紧急、不可逆、只需十秒。Hozo 必须有**自己的**判断依据：人的帧、历史后悔、来源信誉。

**推论三：不评判不等于不学习。** 我们观察**人**的反应，不是 agent 的对错。

**推论四：对话面与动作面分离。** 允许自由对话，但对话只读——不给动作工具；要执行，必须切到动作档案并显式确认。LLM 可以参与解释，但输出只能是提议，不能落盘。

---

## 2. 对象

```text
AttentionRequest   一次到来的请求
  id, source {kind, id, reputation}
  declared {urgency, irreversibility, expectedAction, deadline, estSeconds}
  payloadRef        原始载荷指针
  evidenceRefs      请求方依据（可空 = 低信誉）
  receivedAt

AttentionWindow    人可供支配的一段注意力
  start, end
  depth             deep | medium | glance
  capacity          可用时长（分钟）
  source            calendar | self_declared | inferred
  confidence

AttentionFrame     人对外的切分（长期、声明式；每个域一个）
  domain            work | personal | learning | ...
  goal, inScope[], outOfScope[], deferred[], never[]
  notManaged[]      根本不接进来的域（见 2.2）
  oracle {checks[], doesNotMeasure[]}
  asOf, version

Source             管道（帧之外，见 2.1）
  id, domain, kind: im | agent | calendar | feed | mail
  defaultClass      decide | deadline | signal | outcome   （弱先验，不是判决）
  adapter, authRef

Distinction        对内的切分（每次判断、事件式，见第 3 节）
  id, kind: intake | judge | delivery
  requestIds[]      N:1 时是多个
  before, inside[], outside[], foreground[], background[]
  named[], unnamed[]
  assumptions[]     对请求方 / 对人的假设
  withheld[]        有意不给的（渐进披露）
  newSpace[], negativeSpace[]
  fidelity {checks[], doesNotMeasure[]}
  frameRef, proposalRef, createdAt

Allocation         一次处置（= 我们的决策）
  requestIds[], windowId
  disposition       accept | reject | return | absorb — Hozo 对请求做了什么
  release           self_heal | wait | n/a — 给请求方的放行信号，不是授权能力；outcome 被 low_risk_decide 自动吸收时为 n/a（无信号，仅记账）
  execution         self | delegate | human(reason) | n/a
  form              now | batch | defer — 交付形式槽位；visibility=absorbed 时仅留在 ledger，不代表会投放
  priority          0..3
  visibility        人的可见面：surfaced | listed | absorbed（absorbed=不投放，只留记录/回执）
  mergedFrom[]      N:1 时被合并的 request ids
  policyRef         性质=Pn 应用时指向策略
  priorRefs[]       依据：历史 Decision ids
  preparedPayload   预备好的最小可读上下文
  reason            frameRef + policyRef
  decidedAt
  autonomy          { level, capability, allowed } — 本次处置实际依据的授权审计；如 low_risk_decide，不是 release 的同义词

AttentionDebt      未交付队列（一等对象）
  requestId, age, deadline, priority, whyDeferred
```

这里的 schema 是概念模型；可执行类型以 `src/attention/core/types.ts` 为准。

**没有 `decline`。** Hozo 没有“拒绝交付”的义务或权限：只有**低优先级**与**已延后并且可感知**。被延后的项必须可列出、可查看、可重新提高优先级——不允许“悄悄消失”。

Policy 是常驻规范层，不是 Distinction / Decision / Log 之一；当前存放于 `attention/policies.yaml`（见 §11.9）。

### 2.1 三层分离：帧 / 源 / 策略

同一个问题（“什么值得占用注意力”）必须在三个地方回答，不能混在一个文件里：

| 层 | 文件 | 回答什么 | 谁写 | 变化频率 |
|---|---|---|---|---|
| **语义层** | `attention/frames/<domain>.md` | 什么值得占用（按**决策类别**，不按来源） | 人 | 周–月 |
| **管道层** | `attention/sources.yaml` | 从哪接、接到哪个域 | 配置 / 工程 | 天–周 |
| **策略层** | `attention/policies.yaml` | 哪些策略生效（outcome/outOfScope 吸收、merge 边界、生命周期；预算/静默/优先级在帧） | A_attn（生命周期）/ owner（语义边界） | 周 |

**帧里不写来源。** “飞书”不是帧的条目；“老板在飞书里 @ 我、要我拍板”才是。原因：

1. 每加一个源就改帧 → 帧退化成集成清单，人就再也不读它了；
2. 同一来源里重要性完全不同（飞书里既有决策也有“收到”）；
3. 来源会变成重要性的懒惰代理——“飞书来的都重要”正是路由器要避免的偏见。

**多域帧。** 若 Hozo 要管“用户想要它管的所有输入”，单一全局帧必然太粗。按域拆分，运行时激活其中一个：

```text
attention/frames/work.md
attention/frames/personal.md
attention/sources.yaml      # 每个源 → 一个 domain
attention/policies.yaml     # 全局策略库；预算 / 静默 / 优先级仍属帧
```

这正是旧设计里 `ActiveFrame` 的原意：**当前激活的那个帧**。只是持有者从 agent 换成了人。

### 2.2 `never` / `outOfScope` / `notManaged` 三分

| 字段 | 含义 | 行为 |
|---|---|---|
| `outOfScope` | 不值得占用，但可以知道 | 可批量、可列出 |
| `never` | 看到了，但永不打扰 | 进账本，不进交付 |
| `notManaged` | **根本不接进来** | 不进入系统，不产生记录 |

三条不能合并：合并之后，“我没打扰你”就无法区分是“我判断过”还是“我根本没看”。

---

## 3. 变换层：三个切分，一条链

### 3.1 链路

```text
请求(cut_R) → 归一(cut_I) → 判断(cut_J) → 交付(cut_H) → 人的动作
```

- **cut_R 请求方切分**：它在自己的上下文里认为什么相关、什么紧急。通常隐含，未必写出。
- **cut_I 归一切分**：哪些请求是“同一个决定”——这是 N:1 合并的前提。
- **cut_J 判断切分**：给这个人、在这个窗口、以什么形式、给多少、扣多少。
- **cut_H 人的帧**：此刻在意什么、排除什么、延后什么。

**AttentionFrame 对外**（长期、声明式、一个）；**Distinction 对内**（每次判断、事件式、很多）。
同一个 schema，两种节奏——这就是为什么 Distinction 不能丢：它是**判断层的记忆**，而 AttentionFrame 是**人的契约**。

### 3.2 不是 1:1

| 变换 | 例子 | 需要的切分 |
|---|---|---|
| **N:1 合并** | 五个 agent 报同一个 CI 红 | cut_I：判定“同一个决定” |
| **1:N 渐进披露** | 先信号（有事）→ 再摘要 → 再细节 | cut_J 每跳重切，并记录 withheld |
| **1:0 吸收** | 改名、格式化，落在帧内 | cut_J 判“无需占用”，但必须留痕 |
| **1:many 跨窗** | 预算审批延到下一个窗口，重新给数 | cut_J 重切 + frame 变化 |

所以“请求 → 注意力”是一张**多对多投影**。每一跳都可能丢东西；**丢掉的部分（withheld / negativeSpace）才是审计与学习的对象**。

### 3.3 Distinction 的三个新职责

**1）变换溯源（审计链）**

```text
Attention Trace
  requestId → intakeId → judgmentId(s) → allocationId(s)
            → deliveryId(s) → humanActionId → regretId
  每个节点带 cutRef
```

它能回答三个以前答不了的问题：为什么给我看这个？为什么是这个形式？你扣掉了什么？

**2）归因单元（产品演进）**

后悔标签落到**具体切分**，于是能定位到模块：

| 后悔类型 | 归因层 | 修什么 |
|---|---|---|
| 不该合并 | cut_I | 合并判据 |
| 该说的没说 | cut_J.withheld | 呈现策略 |
| 该早点给 | cut_H / window | 帧或窗口 |
| 形式不对（太长 / 太短） | cut_J.form | 压缩与模板 |

没有切分，后悔只能记成“错了”，无法定向演进。

**3）一致性校准（judge 质量）**

同类请求的 cut 可比 → 测 **cut stability**。这是结果指标之前的**领先指标**：判断不稳，结果迟早抖。

### 3.4 三个直接复用

- **省成本**：cut hash 相同 → 复用判断，不重复调 judge。
- **回归检测**：改 prompt / 换模型 → 比 cut diff，看判断是否漂移（早于结果指标）。
- **评测语料**：cut 集合就是 judge 的评测集，且带真实后悔标签。

### 3.5 交付契约：六行桥

任何请求在占用人的注意力之前，必须先产出一张**六行桥**。没有桥，不交付。

```text
【实现层】发生了什么（≤1 行）
【设计层】对目标的影响：无 / 一句
【性质/权限】新策略 → 需你 / 策略 Pn 应用 → 我可自决 / 纯实现 → 无需
【依据】与历史决策 Dk 一致 / 冲突 / 无先例
【落账】处置=<accept / reject / return>；放行=<self_heal / wait / n/a>；投放=<无 / 摘要 / 批量 / 延后 / 现在 / 不投放（无需关注）>；visibility=<surfaced / listed / absorbed>
【证据】链接
```

【落账】是**已落账的 allocation 记录**，不是对未来默认的承诺。它如实打印 ledger 的 `disposition`（处置）、`release`（给请求方的放行信号，不是授权能力）和 `visibility`（实际可见面）；投放由 visibility 派生：`visibility=absorbed` 时必须显示“不投放（无需关注）”（旧版 absorb 记录显示“不投放（历史记录）”），不能把记录的 `form=defer` 当投放展示。本次依据的授权能力看【性质/权限】里的 `autonomy.capability`（如 `low_risk_decide`），不要和 `release=self_heal` 混为一谈；outcome 经 `low_risk_decide` 判为无需关注时没有向请求方发出的放行信号，显示 `放行=n/a`。

**outcome 吸收的判定边界。** 来源 class 只是弱先验。只有已配置的可信 LLM judge 判定为 outcome 时，`low_risk_decide` 才可授权吸收；无 LLM judge、judge 失败或只有无模型 rule judge 时，outcome 一律 `accept` 交人，不自动吸收。不存在确定性短语分类器。

**条件行（按需追加，不可省略）：**

- **任务型请求**必须加 `【执行】自执 / 委派 / 人工（原因）`；
- **N:1 合并**必须加 `【合并】并入 <id>`，并在账本记 `coalescedFrom`。

**七条规则：**

1. **【性质】是 re-entry 开关。** 只有“新策略”需要展开设计层；“策略应用”“纯实现”只给 Policy 引用，人不必重建上下文。
2. **【落账】是 `A_attn` 已记录的处置，且是三段式，不是一句“延后 / 批量”：**
   - **处置**（disposition）：Hozo 对这条请求做了什么（当前产生 accept / reject / return；旧版 absorb 记录只读为历史记录）；
   - **放行**（release）：Hozo 给请求方的信号（self_heal / wait / n/a）。它是信号，不是授权能力；outcome 经 `low_risk_decide` 判为无需关注时为 n/a（不发信号，只是记账）；
   - **投放**：Hozo 怎么占用人的注意力，必须按 `visibility` 派生：`absorbed` → 不投放（无需关注）；`surfaced` / `listed` 才按记录的 form 显示现在 / 批量 / 延后。`form=defer` 在 `visibility=absorbed` 时只是 ledger 里的历史字段槽位，不代表会延后投放。
   `A_ext` 的默认属于**任务**（等待 / 继续 / 升级），与 `A_attn` 的默认是两回事；桥必须同时写清，**不得用一个替代另一个**。
3. **`A_attn` 的“放行”是信号，不是命令。** 它能拒绝 / 打回 / 放行一条请求，但不能强制 `A_ext` 改变任务行为；若 Hozo 有代行授权（`act` 级），必须单列“代行”，不能藏在“默认”里。
4. **一次交付只放一个决策。** 多个决定必须拆成多张桥；状态进摘要，不进决策。
5. **任务型请求走执行阶梯：自执 → 委派 → 人工。** 自执指 Hozo 用自身工具（browser / computer / CLI / API）完成；委派指交给 agent / sub-agent；只有前两级都不可行，才写“人工”，并写明原因。**不得把可自执 / 可委派的任务外包给人**——这是“任务逃避”，对称于 M10 的“决策逃避”。
6. **合并必须留痕。** N:1 时在桥里写 `【合并】并入 <id>`，账本记 `coalescedFrom: [...]`；人不该看到四条同源请求。
7. **每一行都进账本。** “应并入 / 需执行 / 自执 / 人工原因”不是聊天注释，是交付记录的一部分。

**常见默认（core set，不是全集）：**

| 请求类型 | 处置 | 放行 | 投放 |
|---|---|---|---|
| 不合理状态同步 | 拒绝 | 自愈放行 | 无 / 摘要 |
| Error 中断 | 接受 | 等待 / 重试 | 判优先级 → 降 re-entry → 排窗 |
| 伪决策 / 伪选型 | 打回（补充分性） | 默认推进（可逆）/ 暂停（不可逆） | 暂不占用 |
| 充分决策 | 接受 | 等待 | 现在 / 下一窗 |
| 选型 | 接受 | 等待 | 现在（选项 + 代价） |
| 结果 / 回执（low_risk_decide 判为无需关注，需可信 LLM judge） | 接受（不投放） | 无（n/a） | 不投放（无需关注，仅记账） |
| 越界 / 不可逆 | 接受 | 暂停 | 现在（强制） |

**三条使用规则：**

1. **三段是必答问题，值可扩展。** 表内是核心默认；表外动作用 `other: <一句话>` 追加到【落账】行，并登记为候选默认（带假设和退役条件）。**遇到表外动作，A_attn 必须说“这是新默认，我先这样做并记录”，而不是硬塞进表内。**
2. **模板是 prior，不是 policy。** 帧可以按 goal / source / 时段覆盖；覆盖必须留痕，并进入周复盘。
3. **按结果度量，不按标签计数。** 看拒绝后返工率、自愈后出错率、打回后补足率；不看“拒绝了多少条”。

**不可逆或帧外**时，默认一律降级为“接受 + 暂停 + 现在”——自愈放行只在可逆且帧内成立。

**为什么 `A_attn` 的默认更合理**：它按人的注意力预算与帧计算；`A_ext` 的默认按任务计算。两者冲突时，桥让人看到冲突，而不是替任何一方静默裁决。

**格式纪律**：桥本体 ≤300 字；原文作为附录链接。

### 3.6 放大还是约束：正例 / 反例

三段式默认表的价值是“可读、可测、可授权”；风险是“把判断压成填表”。用下面的正 / 反例判断它当前站在哪一边。

**判据**

> 遇到表外动作时，`A_attn` 能不能说“这是新默认，我先这样做并记录”？
> 能 → 它在放大；只能说“不符合模板” → 它被约束了。

**正例（放大）**

1. 表外动作走 `other` + 登记候选，而不是硬塞进表内。
2. 复合动作可以拆成多条默认（一条吸收、一条打回、一条排窗），而不是压成一个三段元组。
3. 帧按 goal / source / 时段覆盖模板，覆盖留痕。
4. 度量看结果（返工率、自愈出错率、补足率），不看标签计数。
5. **任务型先走执行阶梯**（自执 → 委派 → 人工），人工必须写原因。

**反例（被约束的五个信号）**

1. **表外动作无处安放**：只认表内值，新动作被挤进旧桶或判“不符合”。
2. **复合动作被压平**：一条请求需要一组动作时，三段式表达不了。
3. **表格变成检查表**：“三段填满就算合规”，判断被形式替代。
4. **标签 KPI 化**：拒绝率、自愈率好看，真实注意力没省。
5. **过早冻结本体**：分类还没被验证，就写成了枚举。
6. **任务逃避**：把可自执 / 可委派的任务外包给人（截图、点击、填表、下载等）。

**好处（保留这张表的理由）**

- 可读：10 秒看懂“这条请求被怎么处理”。
- 可测：拒绝率、自愈率、打回补足率、返工率。
- 可授权：按类授权（“状态同步你可以自愈放行”）。
- 可归因：后悔时能定位到“处置错了”还是“投放错了”。
- 可契约：请求方知道会得到什么默认。

**坏处（它反噬的方式）**

- 闭合偏见：新动作被模板吃掉。
- 规则引擎化：判断退化成填表，M10 的依据充分性被架空。
- Goodhart：标签指标好看，真实注意力没省。
- 压平复合动作：一条请求需要一组动作时无法表达。
- 过早本体化：把一次假设当成长期本体。

一句话：**表是 prior，不是 policy；问题是固定的，答案是开放的。**

### 3.7 逃避检查表（交付前自检）

交付前，`A_attn` 对这条请求跑一遍七项检查。**任一命中，先修请求，不交付。**

| 类型 | 表现 | 正确做法 |
|---|---|---|
| **决策逃避** | 依据充分仍请示 | 自决，或给默认 + 异议窗口 |
| **任务逃避** | 可自执 / 可委派的任务外包给人 | 执行阶梯：自执 → 委派 → 人工（写原因） |
| **验证逃避** | 让人验证本可自动验证的事 | 先跑 oracle；不能自动才上报 |
| **分析逃避** | 倾倒原始状态 / 上下文，不做综合 | 结论 / 影响 / 选择在前，原文在附录 |
| **状态逃避** | 高频状态同步代替决策 | 状态进摘要；一次交付一个决策 |
| **归因逃避** | 报失败但不给根因 / 责任 / 下一步 | 带根因假设、证据、下一动作 |
| **边界逃避** | 范围 / 权限不明，留给人定义 | 显式声明假设与越界点 |

**三条规则：**

1. 七项是**自检**，不是给用户的问卷；命中项必须在桥里被修掉，而不是转成话术让用户选。
2. 与 `【性质/权限】` 联动：命中任务逃避 → 必须走执行阶梯；命中决策逃避 → 必须回到 M10 依据检查。
3. 每周复盘统计七类命中次数；某一类持续高 → 走“优化”维度（改源、改模板、改策略），不靠提醒。

**共同结构**：把本该自己承担的 <决策 / 执行 / 验证 / 分析 / 判断 / 归因 / 划界> 转嫁给用户。
**对称原则**：每一种逃避，都对应一条“约束放大自主”的边界；边界写清，才允许放大该类自主。

---

## 4. 供给与需求：两阶段

不是实时中断处理器，是**窗口前的编译调度器**。

```text
[持续 · 离线/异步]
  请求到来 → 归一/去重/合并(cut_I) → 判断(cut_J) → 预备交付物 → 排入窗口
                                                        ↓
[窗口到来 · 在线/极短]
  交付（已预备）→ 人的动作 → 记账 → 更新帧
```

- **预备可以慢**：调用 deepseek-flash 分类、生成最小上下文、准备选项。
- **交付必须快**：内容已算好，人看到的是一张卡，不是一次推理。
- **紧急通道**：允许“先可见、后给答案”。urgent 是 allocation 的一个结果，不是绕过判断：命中的请求可以越过普通窗口与静默，但不能越过 `never`。它只由 A_hozo 的具体紧急证据（`urgency.immediate` 且 evidence 非空，依据记入 allocation）授权；deadline 类、不可逆、临近截止、来源阻塞或传输截止本身都不是紧急，更不是请求方自述“急”。urgent 默认开启，用户可关闭或选择通知粒度。
- 真正的时间约束不是单次判断，而是**窗口截止时间**。

---

## 5. 为什么必须自有 harness

| 控制点 | 为什么不能外包 |
|---|---|
| 人的帧（memory） | 私有、长期演化；存在外部 session 里就丢了 |
| 检索（RAG） | “上次为什么延后同类请求”必须能查到 |
| 技能（skills） | 分类 / 摘要 / 追问 / 批处理都是可演化技能 |
| 压缩与呈现 | 决定 re-entry cost |
| 工具 | 读日历、写账本、发通知、改配置 |
| 评测 | 评测对象是**路由质量**，不是回答质量 |
| **源适配** | 多源接入、归一、鉴权都在自己的管道里；外部 harness 不会替你做 |
| **帧的激活** | 哪个域、哪个帧生效，是需求侧的状态，不是外部的 |

**关键隔离**：内部 LLM 的输入**不来自用户会话**，而是内部状态与用户配置。用户提 issue 属于产品演进，不是运行时输入。
**我们的 LLM 不是聊天的助手，是看门的调度员。**

---

## 6. 与 Distinction 的关系

- **AttentionFrame**：对人的切分，声明式、长期、慢。
- **Distinction**：对判断的切分，事件式、每次、快。
- 两者同 schema，不同节奏；**Frame 是契约，Distinction 是过程**。

原 Hozo 的 distinction 资产全部保留，位置调整：

| 原 | 新位置 |
|---|---|
| Distinction | 判断侧（cut_I / cut_J），见第 3 节 |
| negativeSpace / outside / unnamed | 审计的**核心**：被扣掉的东西 |
| FrameCard | 交付时的上下文卡（降低 re-entry cost） |
| FrameDiff | 帧漂移检测 → 积压重分类 |
| Chronicle | 注意力账本的回放层 |
| A/C/E/F 实验 | 改写为**交付精度实验** |

---

## 7. 架构：三层

| 层 | 谁 | 回答什么 | 约束 |
|---|---|---|---|
| **L0 策略** | policy engine + **配置** | 不变量与默认值 | 不可被模型覆盖；纯函数 |
| **L1 判断** | judge（deepseek-flash） | 是什么？多深？多急？怎么讲？ | 产出 Distinction + proposal |
| **L2 人** | 用户 | 接受 / 延后 / 后悔 | 最终权威 |

**L0 是配置驱动，不做推理。** 关键配置：

- `askForClarification`：拿不准时是否允许向请求方追问（默认关）；
- `defaultBehavior`：信息不足时的默认动作（默认 defer，下一个窗口再判）；
- `quietHours` / `budget` / `priorityRules`。

不建“不可逆识别器”——那是推理，交给 judge 与配置。

---

## 8. 指标

| 指标 | 定义 | 方向 |
|---|---|---|
| 交付精度 | 帧外请求中被正确提前交付的比例 | ↑ |
| 漏看率 | 延后超过截止仍未交付的比例 | ↓ |
| 静默质量 | 被吸收的请求中事后被重新拾起的比例 | ↓ |
| attention per accepted decision | 注意力成本 / 被接受决策 | ↓ |
| re-entry cost | 交付后到第一个有效动作的时长 | ↓ |
| decision reuse rate | 复用已有帧 / 结论的比例 | ↑ |
| 后悔率 | “不该给我 / 该早点给”的比例 | ↓ |
| **cut stability** | 同类请求的切分一致率 | ↑ |
| 债务年龄 | AttentionDebt 中位滞留时长 | ↓ |

不合成总分；每个指标附“它测不到什么”。

---

## 9. 不做什么

- 不做 agent runtime / 编排 / 多 agent 调度
- 不做验证器 / oracle / 正确性评判
- 不做模型路由 / 订阅复用
- 不做屏幕录制、全量行为监控、生产力打分
- 不用 LLM 判断“这个 agent 的决定对不对”
- 不把注意力变成分数

---

## 10. 与 前序系统 的关系

- **不同侧**：前序系统 是供给侧核心（能力 + 边界 + 证据）；Hozo 是需求侧调度（注意力）。
- **接缝**：请求可携带 evidence / claim 作为可信度输入；Hozo 不依赖、不评判。
- **可替代性**：若核心自建注意力层，Hozo 可被替代——除非“人的帧”始终私有、声明式、不可被核心观测。

---

## 11. 价值模型与自主层级

> 第 0 节的展开：Hozo 在注意力预算 B 下最大化 V。它承认两件事：**自主有两个层级**；**价值不是逐项可加的**。这里的 `v_i` 是处理该请求给**人的注意力**带来的价值，不是请求方的自评。

### 11.1 两个自主层级

| 层级 | 是什么 | 谁决定 | 对 Hozo 的作用 |
|---|---|---|---|
| **`A_ext` 外部自主** | 外部 agent 能不问就做什么 | 各 agent / 前序系统 的 gate | 只影响**请求的质量与数量**，间接影响管理效率 |
| **`A_hozo` 自身自主** | Hozo 自己能不问就做什么 | 用户（默认最高 level 3；可随时调整，按动作校准） | **直接乘在 V 上**：降 `c_i`、升 `v_i` |

外部自主不是 Hozo 能改的变量。Hozo 能做的是通过源侧反馈（“这类别发我”）**间接影响**请求分布，但不能替 agent 决定它敢不敢放手。

### 11.2 `A_hozo` 的四个级别

| 级 | 名称 | 它能做什么 | 效果 |
|---|---|---|---|
| 0 | `present` | 只排序、只呈现 | 基线 |
| 1 | `prepare` | 预编译上下文、预写选项、预答 | `c_i` ↓（再入成本） |
| 2 | `decide` | 低风险项自己处理，只记账 | 部分项 `c_i → 0` |
| 3 | `act` | 在声明边界内代你行动 | 不花注意力也产生 V |

**默认与变更。** 默认自主级别是 3（最高）；未声明 `autonomy` 的旧帧也按 3 生效。用户可随时向任一方向直接调整级别（不要求逐级），每次 grant / revoke / change 写 `autonomy` ledger 事件。`evidence` 只作描述性审计，不是数值门槛；降级（revoke）随时允许。初始 Frame 显式写 `autonomy:{level:3, actionGrants:[]}` 并保留默认 policies；`actionGrants` 默认空。

**默认校准。** `HOZO_AUTONOMY_CALIBRATION` 默认 `hold`：用 ledger 里的用户动作收紧相关 capability 的 hold，只收紧、不升级；`observe` 只记 would-hold 审计，`off` 关闭。校准不改变配置等级，决定权始终在用户。

**模型就绪是 A_attn 的前置门。** 只有 **Judge 与 Prepare 都配置为可用的真实 LLM**（非 mock、key 存在）时，且 Frame 已定义，A_attn 的 autonomy 能力（`prepare_context` / `self_heal` / `low_risk_decide` / `bounded_act`）才启用；任一未配置、缺 key 或为 mock，或 Frame 仍是首装占位 → effective autonomy 0，不提供任何 A_attn 能力，也不做确定性窗口 / 优先级 / 合并 / escape 约束。源事件只记录为 held/unprocessed，不产生 allocation、prepared 或注意力卡片；阻塞来源决策不被认领，留在来源原生界面。模型/Frame 就绪后，daemon 每 tick 有界推进 held：新 held 先经 Judge/Prepare 评估（`held_eval`）再自动释放进正常注意力面；旧版 `A_attn unavailable` 分配通过追加新 revision + `held_transition` 收编（旧事件不改写）；评估/收编失败写 `held_transition outcome=needs_repair` 并以可见异常记录呈现；仍持有（未就绪）时归档写 `archive`，显式释放保留 `POST /api/held/release`。`/api/autonomy` 与 `/api/status` 暴露 `modelReadiness { judge, prepare, ready }` 与 held 计数；UI 显示未就绪原因，capabilityStatus 全部未授权。这里的“就绪”是配置门，不是连通性测试。旧的 `reject_pseudo` 能力当前没有运行时消费者，不报告为已实现/已授权。

**各自主等级的行为门（runtime gates）：**

- **0 `present`**：只呈现。ingest 不写 prepared；outOfScope / outcome 改为 `accept` / `now` / `surfaced` 交人；escape 不改变 allocation。`never` 始终是人的硬边界（始终 reject，不依赖 autonomy）。
- **1 `prepare`**：增加 `prepare_context`。ingest 才写 prepared（及 model prepare）；daemon 的异步 `upgradePrepared` / `upgradeJudged` 也检查同一授权。
- **2 `decide`**：增加 `self_heal` / `low_risk_decide`；适用 outcome / outOfScope 的分支，并仍须 policy gate 通过。当前快照没有会改变处置的 `reject_pseudo` / delegate / return 消费者；escape 检测仅记录审计，不改变 allocation。
- **3 `act`**：增加 `bounded_act`。现有自动执行 consumer 是 DSH approval 与 Claude `PermissionRequest`；需要 level 3 + 唯一匹配的 `actionGrant`（capability + verb，可选 `toolNames` 允许表、`policyId`、`expiresAt`）；若 grant 指定 `policyId`，该 policy 必须被 Frame 确认且运行时实现，未指定时不以 policy 为额外门。无 grant、歧义、过期、未确认/未实现 policy、tool 不匹配时一律交用户。`Allocation.autonomy` 记 `{level,capability,allowed}` 作为逐级审计；`actionGrants` 的 grant / revoke 也写 `autonomy` ledger。自动回答时 `by='a_attn'`，`resolution.authorization` 记 level / capability / grantCapability / grantVerb / policyId。撤销（level 3 带 `actionGrants:[]` 或降级）后下一个请求即不再自动。

**默认安全的有界代行入口。** 默认 `actionGrants` 仍为空，不默认开放任何工具。用户在真实的待决 DSH 审批 / Claude 权限卡上一次性确认「未来 24 小时自动放行此工具」时，UI 调用 `POST /api/autonomy/quick-grant`（需本地 UI token；`requestId` 仍是 live pending 且 capability / tool 与来源请求一致；effective level 3 且模型与 Frame 就绪），以用户身份写入 capability + tool 精确、24h 过期、`verb: allow_once` 的 grant，并写 `frame_changed`（reason `quick action grant`）与 `autonomy` 审计（`by: user`）；同一次确认随后对当前请求发送 allow_once；该 resolution 仍先记 `submitted`，DSH 来源 ack（Claude 为 hook 响应成功写出）后才 `succeeded` 并有 receipt，UI 在回执前只声称“已提交”。后续由 daemon 在 Judge 接受且匹配 grant 时自动执行，resolution 记 `by: a_attn` 与 authorization，来源 ack 后给 receipt。已有同工具冲突 grant（如 reject）时不覆盖而返回 409；重复确认幂等（`alreadyCovered`，不重复写帧/审计）。**Settings → Autonomy** 显示每个 grant 的 scope / 到期 / 策略并逐项撤销；撤销与过期只阻止未来自动执行，已经发给来源的允许不可撤回。

**Policy gate。** outcome / outOfScope 的 A2 分支，除 autonomy level 外还必须由 `Frame.raw.policies` 确认 `P-ATTN-02` 且该 policy 在 library 中 active 且有运行时实现；`loadFrame` 附带按文件 mtime 刷新的 active-library 视图，present-but-unreadable 的库 fail-closed；policy 未确认/未实现/非 active 时不改变 disposition，并如实记 `autonomy.allowed=false`。merge 也需 confirmed、library-active 且已实现的 P-ATTN-04，否则不合并。P-ATTN-01 / 03 / 06 没有会改变处置的消费者，已由 A_attn 自主退役（retired；Frame 确认已清理），不能被报告为 effective；策略库生命周期由 A_attn 维护，改变处置语义/边界/权限的策略变更新增或变更仍需 owner 确认。`maintainPolicies` 核对 Frame 确认与 active+implemented 集合并清理失效确认。rejudge / reallocate 得到 `policyRef` 时必须同写 `policy_hit`；`never` 的 reject 是硬边界，不算 policy hit。`/api/policies` 以 ledger 导出的 `hitCount` / `lastHit` 为准，并展示 `confirmed` / `implemented` / `effective` 与 health 候选。

**Claude PermissionRequest 的特别语义。** resolution 先写 `submitted`；在 hook 的 HTTP decision 响应成功写出后，同 id 追加 `succeeded` + receipt。响应未写出 / 被取消时保持 `submitted` 或 `cancelled`——成功来自响应写出，不是独立的 host ack。

### 11.3 价值分解

`v_i` 不是单一量，至少四块：

| 分量 | 定义 | 典型场景 | 估计方式 |
|---|---|---|---|
| `v_disagree` 分歧价值 | 你的介入改变 agent 默认的程度 | 选型、边界、对外承诺 | `P(分歧) × 后果 × 不可逆` |
| `v_monitor` 监控价值 | 即使不改变决定，“知道重要的事在正常推进”本身有价值 | 关键项目进度、外部依赖状态 | 战略权重 × 波动性 × 耦合度 |
| `v_option` 期权价值 | 现在看，是为了让未来的决定更便宜 | 架构评审、周复盘 | 未来决策成本的折现 |
| `v_risk` 保险价值 | 强耦合系统里，未观察的小偏差会级联 | 资源池、外部系统、物理世界 | 耦合度 × 尾部损失 |

```text
v_i ≈ v_disagree + v_monitor + v_option + v_risk + 相互作用
```

**关键修正**：只按 `v_disagree` 排序会出问题——一切正常时你永远不看，直到它不正常。监控与期权价值必须**单独预算**，不能靠“分歧”触发。

### 11.4 三个预算桶

| 桶 | 占比（建议） | 触发 | 目的 |
|---|---|---|---|
| **例外桶** | 60–70% | 分歧、越界、异常 | 纠偏 |
| **监控桶** | 20–30% | 周期 / 重要性 | 保持情境意识 |
| **投资桶** | 10% | 周复盘、架构评审 | 积累期权 |

比例写在帧里（`allocation.reserve`），不靠每次临时判断。监控桶的存在，就是对“重要的事即使正常推进也要看”的制度化回答。

### 11.5 从背包到覆盖

| 模型 | 形式 | 适用 | 代价 |
|---|---|---|---|
| **M0 背包** | `max Σ v_i x_i, s.t. Σ c_i x_i ≤ B` | 启动期、项间独立 | 最低 |
| **M1 分桶** | 三个桶各自背包 | 需要监控与投资 | 低 |
| **M2 覆盖** | `max f(S)`，f 单调次模，`Σc ≤ B` | 项间耦合、同源边际递减 | 中；贪心给 1−1/e |
| **M3 耦合** | M2 + 显式成对项 | 复杂系统、物理世界 | 高 |

次模性对应一个直觉：**同一个项目看第二眼的价值，低于看另一个项目第一眼**。注意力应该覆盖不确定性，而不是重复确认已知。

### 11.6 外部系统与物理世界

外部约束（其他产品、网络、资源池）与物理世界，改变三件事：

1. **波动性** → 监控频率：`采样频率 ∝ 波动 × 耦合 × 不可逆 / 可观测性`；
2. **耦合** → 一次观察可更新多个信念，单次 `v` 变高；
3. **不可逆** → 迟到的代价指数上升，`v_risk` 与 deadline 权重上升。

这三条应该成为 `sentinels` 的参数，而不是人肉估计。

### 11.7 边界

- `v_i` **不能由请求方自评**（会系统性高估）；由 Hozo 或独立 judge 估。
- `v_monitor` 需要人的战略输入（帧里的 goal 权重），不能纯推断。
- M0 够用时不要上 M2——**模型复杂度本身也是注意力成本**。

### 11.8 三维与价值模型

| 维度 | 改变什么 | 对 V/C 的作用 |
|---|---|---|
| **分配** | 选哪些请求进入注意力 | 提高 `v` 的命中率 |
| **转化** | 改变单个请求的形式或归属 | 降 `c`，或升 `v` |
| **优化** | 改变请求分布与规则 | 让下一轮的 `v/c` 整体上移 |

**优化是唯一带复利的维度。** 分配和转化在单次交互内结算；优化改变的是下一次的基线。

### 11.9 Policy 库与执行边界

**Policy 不是对象集，是库。**

- **执行面**确定：同一输入同一处置，否则不可审计；
- **维护面**由 A_attn 自主判断并执行：记命中、发现冲突/过期、退役无运行时消费者的 active 声明、按 reviewAt 到期复审并更新日期/命中证据、清理失效 Frame 确认，动作留痕且可回退；不再逐项请求 owner。改变处置语义/边界/权限的策略变更新增或变更仍需 owner 确认。
- 字段：`status / hitCount / lastHit / reviewAt / retireIf / rationaleRefs / owner`，以及退役/复审审计字段（`retiredAt / retiredBy / retiredReason / supersededBy / lastReviewedAt / reviewCount / lastReviewHits / lastReviewLastHit`）。

**三分：**

| 类别 | 例子 | 放哪 |
|---|---|---|
| **不变量** | 不可逆不 self_heal；每次处置写 ledger | 代码，不可配置 |
| **策略** | merge 窗口、outcome 吸收（任务默认委派已退役） | `attention/policies.yaml` |
| **宪法** | 策略生命周期由 A_attn 自主维护；改变处置语义/边界/权限需人确认；不改 notManaged | 协议 / 帧 |

**与记录模型的关系**：Policy 是规范层，不复用 Distinction（描述层）；Policy 引用 Distinction / Decision 作为 `rationaleRefs`，但本身是常驻规则。当前用 YAML 库；当策略变更需要与 Decision 同级审计时，再升为独立记录对象；不采用 Decision 子类型。

**自主维护与 owner 边界。** 策略库的生命周期维护（退役无消费者声明、到期复审、清理失效 Frame 确认、记录命中）属于 A_attn 的治理自主，不需要逐项 owner 确认；维护写入 `.bak` 与 per-entry 审计字段。改变策略的处置语义、边界或权限（例如新增/改变吸收条件、扩大授权范围）仍是 owner 的价值/边界裁决。`retireIf` 的文字条件作为审查证据，不被自动执行。

**执行边界（M10：约束放大自主）：**

| 级别 | 约束 | 换来的自主 | 防止 |
|---|---|---|---|
| **L0 read** | 路径 allowlist、只读、无 POST | 读不用逐次确认 | 越权读 / 泄露 |
| **L1 draft** | 只写 workspace、不执行 | 起草不用逐次确认 | 污染工作区 |
| **L2 act** | 能力档案、sandbox、域名 allowlist | 可执行受控动作（逐次确认） | 任意命令 / 外发 |
| **L3 irreversible** | 人工 + 二次确认、快照/回滚、不自动重试 | 可做高风险动作 | 静默破坏 |

- 确认通道：本地动作台；外部通道只通知，不确认（channels 仍是 Sink）。
- browser：登录态默认禁止、可配置；allowlist 由 A_attn 维护、人可审查；单次授权后加入。
- 二次授权：配置 + 单次许可；owner = user（审计字段）。

---

## 12. 运行契约

这一节记录分配模型落实现有产品时必须保持的状态语义。具体界面分组见 [USER-GUIDE.md](USER-GUIDE.md) §4.1；实现数据流见 [ARCHITECTURE.md](ARCHITECTURE.md)。

### 12.1 交付与账本

窗口到达并投影为 due 时，由显式且幂等的 `POST /api/window-arrivals` 物化（`GET /api/inbox` 只读、不写账本），先过 `canDeliver` 预算检查，通过才写 `delivery` 事件（`windowArrival:true`，含 allocation 的 form / pack）。`delivery` 不是终态：用户 Act 写 `acted` 事件；`acted` / legacy delivery / defer 决定终态。预算 spend 计在 `delivery`（窗口准入），Act 不再重复扣；已 window-delivered 的项 Act 不再被同次预算检查拦，未 delivery 的旧式 Act 仍按原预算检查。

### 12.2 投放面关系

“投放面”不是 当前窗 / 其他窗 之外新增的一级，也不撤掉现有 delivery 方式；页面是可换的投影：

- **当前窗**只放需要你当下处理的事项（accept + due 的重点卡、glance）。
- **其他窗** 分为 **待处理** 与 **无需处理**：**待处理** 包含 **已排期**（有未来窗口或日期，到点后回到当前窗）、**已延后**（有明确返回条件，每项标明来源：Hozo 或来源：你）、**已过期**（排期窗口已过但仍未处理，不会自动改判为无需关注）；**无需处理** 包含 **无需关注**（不需要人的注意力，只读记录）、**异常记录**（机器 / 代理回合错误与记录不完整，只读审计；不算人的义务、不计入未了结、不进入已过期）、**已结束**（终态请求；处理方式与来源回执作为属性显示）。原始 request / allocation 不改；机器/代理错误类异常记录可 **现在处理** 主动接管（记录不完整项只读、仅归档），已延后的可 **重新浮现**。

这些分组、桌面通知 / digest / 报告 / source 原生入口，都从同一个注意力状态模型派生。urgent → 同一 delivery 的高显著形式（桌面通知 / 气泡，按用户粒度）。桌面通知不得只按 pending 数增长触发，必须从这套统一状态派生。source 原生入口仍可存在（Hozo 非排他）。

### 12.3 用户的 Now 权

`window` 只是 A_attn 的排期，不是用户动手的权限。必须保留用户“想现在就处理某一个注意力请求”的能力：任何未处理请求都应该能从 UI 拉到现在（Pull now / resurface / 行内操作 / 搜索或后来选择的等价方式），不能因为 A_attn 把它放在 已排期 / 已过期 / 已延后 就禁止用户动手。用户 pull-now 要留账，可撤销。

当前版本：已排期 / 已过期 / 无需关注 / 机器或代理错误类异常记录 行有 **现在处理**（`/api/pull-now` → 新 revision + `pulledNow=true`；非 accept 会新增一条 human accept/now allocation 把记录拉回）；记录不完整（needsRepair）的异常记录没有可拉回的 allocation，只读、可 **归档**，不提供 **现在处理**；已延后（来源：Hozo 或来源：你）有 **重新浮现**。当前窗 / 已拉取的项有 **撤销拉取**（`/api/unpull`），追加一个恢复原状态的新 human revision，原记录保留。

### 12.4 urgent 与通知

urgent 仅由 A_hozo 的具体紧急证据授权（`router` 只在 judge 给出 `urgency.immediate` 且 `urgency.evidence` 非空时产生 `allocation.urgent`，依据记入 `urgentBasis`）；deadline 类、不可逆、临近截止、来源阻塞或传输截止本身都不自动紧急，也不是请求方的“自称紧急”。它默认开启，允许越过普通 window 与静默，`never` 永不越过。用户可在 **Settings → General → Urgent notifications** 关闭或改通知粒度（Enabled / Granularity: Count 或 Detail），持久化在 `state/ui-prefs.json`。普通 due 不发系统通知，只有 urgent due 数增加才发。

---

## 13. 一句话

> **别人负责“有事找你”，Hozo 负责三件事：**
> **分配**（谁、何时、多少）、**转化**（能不能不占用、或少占用）、**优化**（让下一轮更便宜、更准）。
> **Frame 决定什么值得，Distinction 记录每一次判断怎么切的。**
>
> **帧定义“什么算事”，源定义“事从哪来”，策略定义“一次能花多少”。**
