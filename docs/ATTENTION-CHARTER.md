# Attention Charter v0.14

> 状态：draft 0.14 · 2026-12-17 · **待 owner 审查**
> 修订：v0.14（2026-12-17 晚）默认自主等级 3（未声明也按 3）+ 默认校准 hold + 取消相邻步进限制（可向任一方向直接调整）；v0.13 边界改为「请求局部评估 vs agent 长期评定」，`Allocation` 扩为处置/放行/执行/合并；v0.12 增加 §3.7 逃避检查表（七类）；v0.11 增加任务执行阶梯（自执 / 委派 / 人工）与合并留痕、任务逃避反例；v0.10 增加默认表的正 / 反例与利弊（§3.6）；v0.9 把默认表降为「核心默认」并加三条使用规则（可扩展 / prior / 按结果度量）；v0.8 把 `A_attn` 默认扩为三段式（处置 / 放行 / 投放），并按请求类型给出默认模板；v0.7 增加「六行桥」交付契约（§3.5），明确 `A_attn` 默认 ≠ `A_ext` 默认；v0.6 增加「分配 × 转化 × 优化」三维骨架（§0、§14.8）；v0.5 增加「对话面 / 动作面分离」（§1 推论四）；v0.4 增加第 14 节「价值模型与自主层级」；v0.3 增加「帧 / 源 / 策略」三层分离、多域帧与 `notManaged`；v0.2 恢复 Distinction 为「判断侧切分」、取消 decline、L0 改为配置驱动、新增第 3 节变换层。
> 定位：取代更早版项目宪章的「定位」部分，不取代记录模型与不变量。
> 一句话：**外部世界负责提出请求，hozo 负责在注意力预算下最大化这些请求的价值。**

---

## 0. 定位

hozo 是**注意力管理**产品：管理一个人注意力的总量与结构。

| 维度 | 作用对象 | 回答的问题 | 典型动作 |
|---|---|---|---|
| **分配** | 给定的请求集 | 谁获得注意力、何时、多少 | 窗口、桶、优先级、召唤 / 保护 |
| **转化** | 单个请求 | 能不能不占用、或少占用 | 吸收、推进、预解、复用、压缩 |
| **优化** | 规则、请求分布、系统自身 | 怎么让下一轮更好 | 源侧整形、帧重切、阈值与模板、judge 校准、机制退役 |

- **供给侧**：外部 agent / 产品 / 服务，产生"注意力请求"。
- **需求侧**：hozo 代表**人**，对请求做分配、转化与优化。
- **稀缺资源**：人的注意力。
- **对照**：Magpie 把模型与订阅路由给每个 agent；hozo 管理人的注意力。

效果链是一条闭环：

```
外部请求
  → [优化] 源侧整形：低效请求在源头就不发
  → [转化] 吸收 / 推进 / 预解 / 复用 / 压缩
  → [分配] 按声明的窗口投放
  → 人的注意力 → 决策与回报
  → [优化] 复盘：重切帧、调阈值、改模板、退役机制
  ↺
```

**命名与起点（2026-12-14 补充）：** 亙先 → 惑作 → 分别 → Distinction → Hozo。定位判断：市场普遍重 **decision**、轻 **distinction**；Hozo 从切分开始，但 **Frame（对外、人的契约）与 Distinction（对内、A_attn 的切分记忆）是惑作的两面**，不把任一面单独抬成口号。

**2026-12-14 定位补全（owner 对齐）：** Hozo 是**非排他的注意力投放面**，不是排他的唯一入口。它在用户启用并授权的 source 范围内，承担分类、打回、自愈、合并、排窗口与交付调度；但**人可以随时绕过 Hozo 直接投入注意力**，不要求 source 禁止直接触达，也不把“唯一窗口 / bypass=0”作为承诺或验收项。覆盖范围由用户启用的 sources 决定。Hozo 仍要具备对伪注意力请求的打回、self-heal 等 A_hozo 自主（§14.2 的 0–3 级）；这类自主按 M10 逐级授权、留证据、可后悔。紧急高显著通知（desktop notification / 气泡）是 Hozo 内部的 urgent delivery 形式，不是绕过 Hozo 的外部通道。owner 已确认（2026-12-14）：urgent 默认开启，允许越过普通 window；用户可自行关闭或选择通知粒度；`never` 永不越过。 **2026-12-15 纠偏：非排他 ≠ 降低 Hozo 的能力承诺。** 它只否定“要求 source 禁止直接触达 / bypass=0”的谬误；Hozo 仍应让用户能通过 Hozo 向各个已启用 source 投放注意力并处理决定。source 适配缺口是实现任务，不能用来缩 Hozo 能力集或验收范围。

**Delivery 记账（2026-12-14）：** 窗口到达并由 `/api/inbox` 投影为 due 时，先 `canDeliver` 预算检查，通过才写 `delivery` 事件（`windowArrival:true`，含 allocation 的 form/pack）；`delivery` 不再是终态，用户 **Act** 写 `acted` 事件；`acted` / legacy delivery / defer 决定终态。预算 spend 计 `delivery`（窗口准入），Act 不再重复扣；已 window-delivered 的项 Act 不再被同次预算检查拦，未 delivery 的旧式 Act 仍按原预算检查。

**投放面关系（owner 2026-12-14 再对齐；2026-12-17 N6 窗口外语义落地）：** “投放面”不是 当前窗 / 窗口外 之外新增的一级，也不撤掉现有 delivery 方式。页面是可换的投影：**当前窗**只放需要你当下处理的事项（accept + due 的重点卡、glance）。**窗口外**按用户的问题投影为：**还在等你**——等窗口（accept 且 ds.kind=scheduled；form=now 只等下一个非 glance 窗口、form=batch 等其窗口）、错过窗口（ds.kind=missed，或曾 delivered/surfaced 但窗口已过；到达证据只是徽标）、Hozo 暂缓（accept + form=defer 且没有用户 defer 事件）、你延后的（terminal=deferred，来自用户 defer 事件）；**不用你处理**——只读摘要（非 accept + visibility=listed）、Hozo 已办（非 accept + visibility=absorbed 且有授权或 Frame.never 硬边界，或 a_attn resolution succeeded 且 authorization.allowed）、已结束（ignored、用户 resolved、acted/legacy delivered 或旧的无授权 absorb）；记录不完整单列**待检查**。这些分组、桌面通知 / digest / 报告 / source 原生入口，都从同一个注意力状态模型派生；urgent → 同一 delivery 的高显著形式（桌面通知/气泡，按用户粒度）。桌面通知不得只按 pending 数增长触发，必须从这套统一状态派生；source 原生入口仍可存在（Hozo 非排他）。

**用户的 Now 权（owner 2026-12-14 补充）：** window 只是 A_attn 的排期，不是用户动手的权限。必须保留用户“想现在就处理某一个注意力请求”的能力：任何未处理请求都应该能从 UI 拉到现在（Pull now / resurface / 行内操作 / 搜索或后来选择的等价方式），不能因为 A_attn 把它放在 等窗口 / 错过窗口 / Hozo 暂缓 / 你延后的 就禁止用户动手。用户 pull-now 要留账，可撤销；具体入口形态（inline tool icon / inlineSpan / 拖拽 / 命令等）在调整 UI 时参考 live Magpie。当前版本：等窗口 / 错过窗口 / 只读摘要 行有 Pull now（/api/pull-now → 新 revision + pulledNow=true；非 accept 会新增一条 human accept/now allocation 把吸收项拉回）；Hozo 暂缓 / 你延后的 有 Resurface。**可撤销**：当前窗 / 已拉取的项有 Undo pull（/api/unpull），会追加一个恢复原状态的新 human revision（原记录保留）。

**三条边界：**

1. 任何一维单独拿出来，都会退化成它的一个动作（调度 / 治理 / 压缩）——那不是定位。
2. 分配与转化是逐请求的；只有优化会让"同等投入换到更多价值"复利化。
3. 优化分层：阈值 / 模板 / 排序可自动；帧、窗口、源白名单必须人改。

---

## 1. 边界

| 属于 hozo | 不属于 hozo |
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

**推论一：术语。** 外部叫"请求 / 打断"；我方叫"**交付 / 占用 / 延后**"。我们不做打断，我们做分配。

**推论二：自述不可信。** 请求方会自称紧急、不可逆、只需十秒。hozo 必须有**自己的**判断依据：人的帧、历史后悔、来源信誉。

**推论三：不评判不等于不学习。** 我们观察**人**的反应，不是 agent 的对错。

**推论四：对话面与动作面分离。** 允许自由对话，但对话只读——不给动作工具；要执行，必须切到动作档案并显式确认。LLM 可以参与解释，但输出只能是提议，不能落盘。

---

## 2. 对象

```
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
  disposition       accept | reject | return | absorb — hozo 对请求做了什么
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

**没有 `decline`。** hozo 没有"拒绝交付"的义务或权限：只有**低优先级**与**已延后并且可感知**。
被延后的项必须可列出、可查看、可重新提高优先级——不允许"悄悄消失"。

**Policy 暂不新增对象**：用 Distinction（`kind=policy`）或 `attention/policies.yaml` 表达；等 P2 再决定是否升为独立对象。

### 2.1 三层分离：帧 / 源 / 策略

同一个问题（"什么值得占用注意力"）必须在三个地方回答，不能混在一个文件里：

| 层 | 文件 | 回答什么 | 谁写 | 变化频率 |
|---|---|---|---|---|
| **语义层** | `attention/frames/<domain>.md` | 什么值得占用（按**决策类别**，不按来源） | 人 | 周–月 |
| **管道层** | `attention/sources.yaml` | 从哪接、接到哪个域 | 配置 / 工程 | 天–周 |
| **策略层** | `attention/policy.yaml` | 预算、静默时段、优先级上限 | 配置 | 月 |

**帧里不写来源。** "飞书"不是帧的条目；"老板在飞书里 @ 我、要我拍板"才是。原因：

1. 每加一个源就改帧 → 帧退化成集成清单，人就再也不读它了；
2. 同一来源里重要性完全不同（飞书里既有决策也有"收到"）；
3. 来源会变成重要性的懒惰代理——"飞书来的都重要"正是路由器要避免的偏见。

**多域帧。** 若 hozo 要管"用户想要它管的所有输入"，单一全局帧必然太粗。按域拆分，运行时激活其中一个：

```
attention/frames/work.md
attention/frames/personal.md
attention/sources.yaml      # 每个源 → 一个 domain
attention/policy.yaml       # 按 domain 的预算 / 静默
```

这正是旧设计里 `ActiveFrame` 的原意：**当前激活的那个帧**。只是持有者从 agent 换成了人。

### 2.2 `never` / `outOfScope` / `notManaged` 三分

| 字段 | 含义 | 行为 |
|---|---|---|
| `outOfScope` | 不值得占用，但可以知道 | 可批量、可列出 |
| `never` | 看到了，但永不打扰 | 进账本，不进交付 |
| `notManaged` | **根本不接进来** | 不进入系统，不产生记录 |

三条不能合并：合并之后，"我没打扰你"就无法区分是"我判断过"还是"我根本没看"。

---

## 3. 变换层：三个切分，一条链

### 3.1 链路

```
请求(cut_R) → 归一(cut_I) → 判断(cut_J) → 交付(cut_H) → 人的动作
```

- **cut_R 请求方切分**：它在自己的上下文里认为什么相关、什么紧急。通常隐含，未必写出。
- **cut_I 归一切分**：哪些请求是"同一个决定"——这是 N:1 合并的前提。
- **cut_J 判断切分**：给这个人、在这个窗口、以什么形式、给多少、扣多少。
- **cut_H 人的帧**：此刻在意什么、排除什么、延后什么。

**AttentionFrame 对外**（长期、声明式、一个）；**Distinction 对内**（每次判断、事件式、很多）。
同一个 schema，两种节奏——这就是为什么 Distinction 不能丢：它是**判断层的记忆**，而 AttentionFrame 是**人的契约**。

### 3.2 不是 1:1

| 变换 | 例子 | 需要的切分 |
|---|---|---|
| **N:1 合并** | 五个 agent 报同一个 CI 红 | cut_I：判定"同一个决定" |
| **1:N 渐进披露** | 先信号（有事）→ 再摘要 → 再细节 | cut_J 每跳重切，并记录 withheld |
| **1:0 吸收** | 改名、格式化，落在帧内 | cut_J 判"无需占用"，但必须留痕 |
| **1:many 跨窗** | 预算审批延到下一个窗口，重新给数 | cut_J 重切 + frame 变化 |

所以"请求 → 注意力"是一张**多对多投影**。每一跳都可能丢东西；**丢掉的部分（withheld / negativeSpace）才是审计与学习的对象**。

### 3.3 Distinction 的三个新职责

**1）变换溯源（审计链）**

```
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

没有切分，后悔只能记成"错了"，无法定向演进。

**3）一致性校准（judge 质量）**

同类请求的 cut 可比 → 测 **cut stability**。这是结果指标之前的**领先指标**：判断不稳，结果迟早抖。

### 3.4 三个直接复用

- **省成本**：cut hash 相同 → 复用判断，不重复调 judge。
- **回归检测**：改 prompt / 换模型 → 比 cut diff，看判断是否漂移（早于结果指标）。
- **评测语料**：cut 集合就是 judge 的评测集，且带真实后悔标签。

### 3.5 交付契约：六行桥

任何请求在占用人的注意力之前，必须先产出一张**六行桥**。没有桥，不交付。

```
【实现层】发生了什么（≤1 行）
【设计层】对目标的影响：无 / 一句
【性质/权限】新策略 → 需你 / 策略 Pn 应用 → 我可自决 / 纯实现 → 无需
【依据】与历史决策 Dk 一致 / 冲突 / 无先例
【落账】处置=<拒绝 / 打回 / 吸收 / 接受>；放行=<self_heal / wait / n/a>；投放=<无 / 摘要 / 批量 / 延后 / 现在 / 不投放（已吸收）>；visibility=<surfaced / listed / absorbed>
【证据】链接
```

这一行是**已落账的 allocation 记录**（旧文案叫【默认】），不是对未来默认的承诺。它如实打印 ledger 的 `disposition`（处置）、`release`（给请求方的放行信号，不等于授权能力）、`visibility`（实际可见面）；**投放由 visibility 派生**：`visibility=absorbed` 时必须显示 `不投放（已吸收）`，不能把记录的 `form=defer` 当投放展示。本次依据的授权能力看【性质/权限】里的 `autonomy.capability`（如 `low_risk_decide`），不要和 `release=self_heal` 混为一谈。outcome 被 `low_risk_decide` 吸收时没有向请求方发出的放行信号，桥显示 `放行=n/a`；旧版记录里残留的 `release=self_heal` 槽位按 `n/a（旧记录字段 self_heal，非授权能力）` 展示，不表示使用了「自愈放行」能力。

> **outcome 吸收的判定边界（2026-12-17）**：来源 class 只是弱先验，只有已配置 LLM judge 的判定可授权 `low_risk_decide` 吸收 outcome（judge 返回 outcome 才可吸收；无 LLM judge、judge 失败或只有无模型 rule judge 时 outcome 一律 `accept` 交人，不自动吸收）。不存在确定性短语分类器。

**条件行（按需追加，不可省略）：**

- **任务型请求**必须加 `【执行】自执 / 委派 / 人工（原因）`；
- **N:1 合并**必须加 `【合并】并入 <id>`，并在账本记 `coalescedFrom`。

**七条规则：**

1. **【性质】是 re-entry 开关。** 只有"新策略"需要展开设计层；"策略应用""纯实现"只给 Policy 引用，人不必重建上下文。
2. **【落账】是 `A_attn` 已记录的处置，且是三段式，不是一句"延后 / 批量"：**
   - **处置**（disposition）：hozo 对这条请求做了什么（拒绝 / 打回 / 吸收 / 接受）；
   - **放行**（release）：hozo 给请求方的信号（self_heal / wait / n/a）。它是信号，不是授权能力；outcome 被 `low_risk_decide` 自动吸收时为 n/a（不发信号，只是记账）；
   - **投放**：hozo 怎么占用人的注意力，必须按 `visibility` 派生：`absorbed` → 不投放（已吸收）；`surfaced` / `listed` 才按记录的 form 显示现在 / 批量 / 延后。
   `form=defer` 在 `visibility=absorbed` 时只是 ledger 里的历史字段槽位，不代表会延后投放。
   `A_ext` 的默认属于**任务**（等待 / 继续 / 升级），与 `A_attn` 的默认是两回事；桥必须同时写清，**不得用一个替代另一个**。
3. **`A_attn` 的"放行"是信号，不是命令。** 它能拒绝 / 打回 / 放行一条请求，但不能强制 `A_ext` 改变任务行为；若 hozo 有代行授权（`act` 级），必须单列"代行"，不能藏在"默认"里。
4. **一次交付只放一个决策。** 多个决定必须拆成多张桥；状态进摘要，不进决策。
5. **任务型请求走执行阶梯：自执 → 委派 → 人工。**
   自执指 hozo 用自身工具（browser / computer / CLI / API）完成；委派指交给 agent / sub-agent；只有前两级都不可行，才写"人工"，并写明原因。
   **不得把可自执 / 可委派的任务外包给人**——这是"任务逃避"，对称于 M10 的"决策逃避"。
6. **合并必须留痕。** N:1 时在桥里写 `【合并】并入 <id>`，账本记 `coalescedFrom: [...]`；人不该看到四条同源请求。
7. **每一行都进账本。** "应并入 / 需执行 / 自执 / 人工原因"不是聊天注释，是交付记录的一部分。

**常见默认（core set，不是全集）：**

| 请求类型 | 处置 | 放行 | 投放 |
|---|---|---|---|
| 不合理状态同步 | 拒绝 | 自愈放行 | 无 / 摘要 |
| Error 中断 | 接受 | 等待 / 重试 | 判优先级 → 降 re-entry → 排窗 |
| 伪决策 / 伪选型 | 打回（补充分性） | 默认推进（可逆）/ 暂停（不可逆） | 暂不占用 |
| 充分决策 | 接受 | 等待 | 现在 / 下一窗 |
| 选型 | 接受 | 等待 | 现在（选项 + 代价） |
| 结果 / 回执（low_risk_decide 吸收，需可信 LLM judge） | 吸收 | 无（n/a） | 不投放（已吸收，仅记账） |
| 越界 / 不可逆 | 接受 | 暂停 | 现在（强制） |

**三条使用规则：**

1. **三段是必答问题，值可扩展。** 表内是核心默认；表外动作用 `other: <一句话>` 追加到【落账】行，并登记为候选默认（带假设与退役条件）。**遇到表外动作，A_attn 必须说"这是新默认，我先这样做并记录"，而不是硬塞进表内。**
2. **模板是 prior，不是 policy。** 帧可以按 goal / source / 时段覆盖；覆盖必须留痕，并进入周复盘。
3. **按结果度量，不按标签计数。** 看拒绝后返工率、自愈后出错率、打回后补足率；不看"拒绝了多少条"。

**不可逆或帧外**时，默认一律降级为「接受 + 暂停 + 现在」——自愈放行只在可逆且帧内成立。

**为什么 `A_attn` 的默认更合理**：它按人的注意力预算与帧计算；`A_ext` 的默认按任务计算。两者冲突时，桥让人看到冲突，而不是替任何一方静默裁决。

**格式纪律**：桥本体 ≤300 字；原文作为附录链接。

### 3.6 放大还是约束：正例 / 反例

三段式默认表的价值是"可读、可测、可授权"；风险是"把判断压成填表"。用下面的正 / 反例判断它当前站在哪一边。

**判据**

> 遇到表外动作时，`A_attn` 能不能说"这是新默认，我先这样做并记录"？
> 能 → 它在放大；只能说"不符合模板" → 它被约束了。

**正例（放大）**

1. 表外动作走 `other` + 登记候选，而不是硬塞进表内。
2. 复合动作可以拆成多条默认（一条吸收、一条打回、一条排窗），而不是压成一个三段元组。
3. 帧按 goal / source / 时段覆盖模板，覆盖留痕。
4. 度量看结果（返工率、自愈出错率、补足率），不看标签计数。
5. **任务型先走执行阶梯**（自执 → 委派 → 人工），人工必须写原因。

**反例（被约束的五个信号）**

1. **表外动作无处安放**：只认表内值，新动作被挤进旧桶或判"不符合"。
2. **复合动作被压平**：一条请求需要一组动作时，三段式表达不了。
3. **表格变成检查表**："三段填满就算合规"，判断被形式替代。
4. **标签 KPI 化**：拒绝率、自愈率好看，真实注意力没省。
5. **过早冻结本体**：分类还没被验证，就写成了枚举。
6. **任务逃避**：把可自执 / 可委派的任务外包给人（截图、点击、填表、下载等）。

**好处（保留这张表的理由）**

- 可读：10 秒看懂"这条请求被怎么处理"。
- 可测：拒绝率、自愈率、打回补足率、返工率。
- 可授权：按类授权（"状态同步你可以自愈放行"）。
- 可归因：后悔时能定位到"处置错了"还是"投放错了"。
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
3. 每周复盘统计七类命中次数；某一类持续高 → 走"优化"维度（改源、改模板、改策略），不靠提醒。

**共同结构**：把本该自己承担的 <决策 / 执行 / 验证 / 分析 / 判断 / 归因 / 划界> 转嫁给用户。
**对称原则**：每一种逃避，都对应一条"约束放大自主"的边界；边界写清，才允许放大该类自主。

---

## 4. 供给与需求：两阶段

不是实时中断处理器，是**窗口前的编译调度器**。

```
[持续 · 离线/异步]
  请求到来 → 归一/去重/合并(cut_I) → 判断(cut_J) → 预备交付物 → 排入窗口
                                                        ↓
[窗口到来 · 在线/极短]
  交付（已预备）→ 人的动作 → 记账 → 更新帧
```

- **预备可以慢**：调用 deepseek-flash 分类、生成最小上下文、准备选项。
- **交付必须快**：内容已算好，人看到的是一张卡，不是一次推理。
- **紧急通道**：允许"先可见、后给答案"。
- 真正的时间约束不是单次判断，而是**窗口截止时间**。

---

## 5. 为什么必须自有 harness

| 控制点 | 为什么不能外包 |
|---|---|
| 人的帧（memory） | 私有、长期演化；存在外部 session 里就丢了 |
| 检索（RAG） | "上次为什么延后同类请求"必须能查到 |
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

原 hozo 的 distinction 资产全部保留，位置调整：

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

不建"不可逆识别器"——那是推理，交给 judge 与配置。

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
| 后悔率 | "不该给我 / 该早点给"的比例 | ↓ |
| **cut stability** | 同类请求的切分一致率 | ↑ |
| 债务年龄 | AttentionDebt 中位滞留时长 | ↓ |

不合成总分；每个指标附"它测不到什么"。

---

## 9. 不做什么

- 不做 agent runtime / 编排 / 多 agent 调度
- 不做验证器 / oracle / 正确性评判
- 不做模型路由 / 订阅复用
- 不做屏幕录制、全量行为监控、生产力打分
- 不用 LLM 判断"这个 agent 的决定对不对"
- 不把注意力变成分数

---

## 10. 与 前序系统 的关系

- **不同侧**：前序系统 是供给侧核心（能力 + 边界 + 证据）；hozo 是需求侧调度（注意力）。
- **接缝**：请求可携带 evidence / claim 作为可信度输入；hozo 不依赖、不评判。
- **可替代性**：若核心自建注意力层，hozo 可被替代——除非"人的帧"始终私有、声明式、不可被核心观测。

---

## 11. 90 天

| 阶段 | 周 | 做什么 | 验收 |
|---|---|---|---|
| 骨架 | 1–2 | 七个对象 + 本地 ledger + 声明式帧 | 一条请求能被记录并分类 |
| 两阶段 | 3–4 | 预备队列 + 窗口交付 + 上下文卡；接一个 agent 来源 | 窗口到时交付物已就绪 |
| 自用 | 5–8 | judge + 后悔标签 + 账本 | 三个指标有基线 |
| 对照 | 9–12 | 有调度 vs 只有通知 | 决定继续 / 停 |

**杀判据**：两周内自己关掉；全部调成静默；漏看率高于无调度基线。

---

## 12. 开放决策

| # | 问题 | 状态 |
|---|---|---|
| A1 | 窗口从哪来 | **待定**：建议自报 + 日历，推断只做排序 |
| A2 | 首批请求来源 | **待定**：建议单一 agent（Claude Code / OpenClaw） |
| A3 | 帧的采集 | **已定**：声明优先；从延后 / 拒绝反推；前两周每日 1 分钟确认 |
| A4 | 能否拒绝交付 | **已定**：不能。只有低优先级与可感知的延后 |
| A5 | 不可逆如何判定 | **已定**：配置化（askForClarification + defaultBehavior），不建识别器 |
| A6 | 与旧代码关系 | **待定**：建议保留改造（留 harness 与 trace） |
| A7 | 多域帧如何激活 | **待定**：建议按窗口时段 + 显式切换，v0 先手工 |

---

## 13. 入口文档迁移

定位变了，入口文档不能装作没变——否则就是三个真值源（违反 R9）。做法是**加指针，不删历史**：

| 文件 | 改什么 | 为什么 |
|---|---|---|
| 旧版项目宪章（内部归档） | 不再作为当前定位入口 | 避免旧定位继续被引用 |
| `README.md` | 替换"当前阶段"，加新文档入口 | 它是人的前门 |
| `CLAUDE.md` | 顶部加横幅，改"项目方向"路由 | 它是 agent 的前门；不改会指导未来 agent 建旧东西 |

记录层：审查通过后补一条 Decision（定位变更）+ 一条 Distinction（新定位的切分），用 hozo 自己的账本记 hozo 自己的转向。

---

## 14. 价值模型与自主层级（v0.4 追加）

> 本节补充第 0 节的定位：hozo 不只是"调度器"，而是在注意力预算 B 下最大化 V 的系统。
> 它同时承认两件事：**自主有两个层级**；**价值不是逐项可加的**。

### 14.1 两个自主层级

| 层级 | 是什么 | 谁决定 | 对 hozo 的作用 |
|---|---|---|---|
| **`A_ext` 外部自主** | 外部 agent 能不问就做什么 | 各 agent / 前序系统 的 gate | 只影响**请求的质量与数量**，间接影响管理效率 |
| **`A_hozo` 自身自主** | hozo 自己能不问就做什么 | 用户（默认最高 level 3；可随时调整，按动作校准） | **直接乘在 V 上**：降 `c_i`、升 `v_i` |

外部自主不是 hozo 能改的变量。hozo 能做的是通过源侧反馈（"这类别发我"）**间接影响**请求分布，但不能替 agent 决定它敢不敢放手。

### 14.2 `A_hozo` 的四个级别

| 级 | 名称 | 它能做什么 | 效果 |
|---|---|---|---|
| 0 | `present` | 只排序、只呈现 | 基线 |
| 1 | `prepare` | 预编译上下文、预写选项、预答 | `c_i` ↓（再入成本） |
| 2 | `decide` | 低风险项自己处理，只记账 | 部分项 `c_i → 0` |
| 3 | `act` | 在声明边界内代你行动 | 不花注意力也产生 V |

**递归的"约束放大自主"**：hozo 的默认自主级别是 3（最高；2026-12-17 晚 owner 决定）；用户可随时向任一方向直接调整级别（不再要求逐级），过去的审计成本、后悔率与 N3 memory 只作校准/描述性参考，不再作数值门槛；用户动作默认以 calibration hold 收紧相关能力，决定权在用户。这和 agent 的自主是同一条规则，只是货币换成了注意力。

**模型就绪是 A_attn 的前置门（2026-12-18 owner 对齐）：** 只有 **Judge 与 Prepare 都配置为可用的真实 LLM**（非 mock、key 存在）时，A_attn 的 autonomy 能力（prepare_context / self_heal / reject_pseudo / low_risk_decide / bounded_act）才启用；任一未配置、缺 key 或为 mock → effective autonomy 0，不提供任何 A_attn 能力，也不做确定性窗口/优先级/合并/escape 约束：所有请求一律 `accept` / `now` / `surfaced` 交人，reason=`A_attn unavailable: judge/prepare not configured`，无 autonomy 审计。`/api/autonomy` 与 `/api/status` 暴露 `modelReadiness { judge, prepare, ready }`；UI 显示 A_attn 未启用原因，capabilityStatus 全部未授权。

**已实现模型（2026-12-14）：** `Frame.autonomy = {level:0|1|2|3, evidence:{samples,regretRate,note}, grantedAt}`；未声明时默认 **level 3**（default highest / default enabled；`legacyDefault:true` 仅表示 unconfigured）。2026-12-17 晚 owner 决定：新首装 Frame 显式写 `autonomy:{level:3, actionGrants:[]}` 并保留默认 policies；`actionGrants` 默认空，bounded_act 仍必须逐项精确授权（默认有效能力为 prepare_context / self_heal / reject_pseudo / low_risk_decide，且仍受 confirmed policy gates 约束）。默认校准 `HOZO_AUTONOMY_CALIBRATION=hold`（用 ledger 中的用户动作收紧 capability holds，只收紧不升级；可显式设 observe / off 退出）。`/api/autonomy` GET 返回当前 level/capabilities；POST（本地 token auth）只由用户显式确认：可向任一方向直接调整等级（2026-12-17 取消相邻步进限制）；静态证据门槛已删除（2026-12-17 N3 W5 移除 AUTONOMY_EVIDENCE_GATES / evidence-insufficient）；evidence 仅作描述性只读审计；降级（revoke）随时允许。每次 grant/revoke 写 `autonomy` ledger 事件（by user），frame_changed 同时留账。Runtime gates（2026-12-15，行为级，不只是 release 标签）：level 0 present → ingest 不写 prepared；outOfScope/outcome 改为 accept/now/surfaced 交人判断；escape 不改变 allocation；never 始终是人的硬边界（始终 reject，不依赖 autonomy）。level 1 加 prepare_context → ingest 才写 prepared（及 model prepare）；daemon 的异步 upgradePrepared / upgradeJudged 也检查同一授权；level0 不写 prepared。level 2 加 self_heal / reject_pseudo / low_risk_decide → never→reject、outOfScope→absorb、outcome→absorb、escape 的 task/status/return 生效。Allocation.autonomy 记 `{level,capability,allowed}` 作为逐级审计。level 3 bounded_act 现有自动执行 consumer：DSH approval（已验）与 Claude PermissionRequest（fresh-context VERIFIED 2026-12-15）；仍需 level3 + 唯一匹配的 capability+verb(+toolNames) actionGrant、confirmed policy 条件，且无 grant/歧义/过期/不匹配仍交用户。2026-12-15 加 policy-gate：A2 的 outcome/outOfScope 以及 escape 的 task/status/return 分支，除 autonomy level 外还必须由 `Frame.raw.policies` 确认对应 policy（P-ATTN-02 / 03 / 06）；policy 未确认时不改变 disposition，并如实记 autonomy.allowed=false。merge 也需 confirmed P-ATTN-04，否则不合并；rejudge/reallocate 得到 policyRef 时必须同写 policy_hit；never 的 reject 是硬边界，不算 policy hit。`/api/policies` 以 ledger 导出的 hitCount/lastHit 为准并标 `confirmed`（YAML 中旧 hitCount 占位不作数；lastHit 只采合法时间）。2026-12-15 E2.c：`Frame.autonomy.actionGrants` 允许逐 source capability+verb 授权（只可 level 3）：grant 可带 toolNames 允许表、policyId（需 Frame-confirmed）、expiresAt；`/api/autonomy` 接受并审计 grant/revoke（actionGrants 进入 autonomy ledger 事件）。DSH 审批与 Claude PermissionRequest 在 allocation disposition=accept 且 level3 + 唯一匹配 grant 时由 A_attn 自动回答（by:'a_attn'），resolution.authorization 记 level/capability/grantCapability/grantVerb/policyId；无 grant、歧义、过期、未确认 policy、tool 不匹配一律仍交用户。Claude resolution 先写 status submitted；在 hook 的 HTTP decision 响应成功写出后，同 id 追加 status succeeded+succeeded receipt（来源是 HTTP 响应写出，不是独立 host ack）；响应未写出/被取消则保持 submitted 或 cancelled。撤销：POST level3 带 actionGrants:[]（或降级）后下一个请求即不再自动。

### 14.3 价值分解

`v_i` 不是单一量，至少四块：

| 分量 | 定义 | 典型场景 | 估计方式 |
|---|---|---|---|
| `v_disagree` 分歧价值 | 你的介入改变 agent 默认的程度 | 选型、边界、对外承诺 | `P(分歧) × 后果 × 不可逆` |
| `v_monitor` 监控价值 | 即使不改变决定，"知道重要的事在正常推进"本身有价值 | 关键项目进度、外部依赖状态 | 战略权重 × 波动性 × 耦合度 |
| `v_option` 期权价值 | 现在看，是为了让未来的决定更便宜 | 架构评审、周复盘 | 未来决策成本的折现 |
| `v_risk` 保险价值 | 强耦合系统里，未观察的小偏差会级联 | 资源池、外部系统、物理世界 | 耦合度 × 尾部损失 |

```
v_i ≈ v_disagree + v_monitor + v_option + v_risk + 相互作用
```

**关键修正**：只按 `v_disagree` 排序会出问题——一切正常时你永远不看，直到它不正常。
监控与期权价值必须**单独预算**，不能靠"分歧"触发。

### 14.4 三个预算桶

| 桶 | 占比（建议） | 触发 | 目的 |
|---|---|---|---|
| **例外桶** | 60–70% | 分歧、越界、异常 | 纠偏 |
| **监控桶** | 20–30% | 周期 / 重要性 | 保持情境意识 |
| **投资桶** | 10% | 周复盘、架构评审 | 积累期权 |

比例写在帧里（`allocation.reserve`），不靠每次临时判断。
监控桶的存在，就是对"重要的事即使正常推进也要看"的制度化回答。

### 14.5 从背包到覆盖

| 模型 | 形式 | 适用 | 代价 |
|---|---|---|---|
| **M0 背包** | `max Σ v_i x_i, s.t. Σ c_i x_i ≤ B` | 启动期、项间独立 | 最低 |
| **M1 分桶** | 三个桶各自背包 | 需要监控与投资 | 低 |
| **M2 覆盖** | `max f(S)`，f 单调次模，`Σc ≤ B` | 项间耦合、同源边际递减 | 中；贪心给 1−1/e |
| **M3 耦合** | M2 + 显式成对项 | 复杂系统、物理世界 | 高 |

次模性对应一个直觉：**同一个项目看第二眼的价值，低于看另一个项目第一眼**。
注意力应该覆盖不确定性，而不是重复确认已知。

### 14.6 外部系统与物理世界

外部约束（其他产品、网络、资源池）与物理世界，改变三件事：

1. **波动性** → 监控频率：`采样频率 ∝ 波动 × 耦合 × 不可逆 / 可观测性`；
2. **耦合** → 一次观察可更新多个信念，单次 `v` 变高；
3. **不可逆** → 迟到的代价指数上升，`v_risk` 与 deadline 权重上升。

这三条应该成为 `sentinels` 的参数，而不是人肉估计。

### 14.7 边界

- `v_i` **不能由请求方自评**（会系统性高估）；由 hozo 或独立 judge 估。
- `v_monitor` 需要人的战略输入（帧里的 goal 权重），不能纯推断。
- M0 够用时不要上 M2——**模型复杂度本身也是注意力成本**。

### 14.8 三维与价值模型

| 维度 | 改变什么 | 对 V/C 的作用 |
|---|---|---|
| **分配** | 选哪些请求进入注意力 | 提高 `v` 的命中率 |
| **转化** | 改变单个请求的形式或归属 | 降 `c`，或升 `v` |
| **优化** | 改变请求分布与规则 | 让下一轮的 `v/c` 整体上移 |

**优化是唯一带复利的维度。** 分配和转化在单次交互内结算；优化改变的是下一次的基线。

### 14.9 Policy 库与执行边界

**Policy 不是对象集，是库。**

- **执行面**确定：同一输入同一处置，否则不可审计；
- **维护面**判断：A_attn 记命中、发现冲突/过期、提议修订；语义变更需人确认。
- 字段：`status / hitCount / lastHit / reviewAt / retireIf / rationaleRefs / owner`。

**三分：**

| 类别 | 例子 | 放哪 |
|---|---|---|
| **不变量** | 不可逆不 self_heal；每次处置写 ledger | 代码，不可配置 |
| **策略** | merge 窗口、任务默认委派、outcome 吸收 | `attention/policies.yaml` |
| **宪法** | 新策略需人确认；不改 notManaged | 协议 / 帧 |

**与记录模型的关系**：Policy 是规范层，不复用 Distinction（描述层）；Policy 引用 Distinction/Decision 作为 `rationaleRefs`，但本身是常驻规则。当前用 YAML 库（选项 C）；当策略变更需要与 Decision 同级审计时，再升为第四种记录对象（选项 A），不采用 Decision 子类型（选项 B）。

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

## 15. 一句话

> **别人负责"有事找你"，hozo 负责三件事：**
> **分配**（谁、何时、多少）、**转化**（能不能不占用、或少占用）、**优化**（让下一轮更便宜、更准）。
> **Frame 决定什么值得，Distinction 记录每一次判断怎么切的。**
>
> **帧定义"什么算事"，源定义"事从哪来"，策略定义"一次能花多少"。**
>
> 名字：Hozo（惑作），出自《亙先》「惑作/或作」；命名来源见内部归档的早期宪章 §1。
