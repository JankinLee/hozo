# Hozo 理念对齐

> 一页纸速读。完整模型见 [ATTENTION-CHARTER.md](ATTENTION-CHARTER.md)，当前实现见 [ARCHITECTURE.md](ARCHITECTURE.md)，操作见 [USER-GUIDE.md](USER-GUIDE.md)。评审 issue / PR 前先读这一页。

**核心：外部世界负责申请注意力请求，Hozo 负责在注意力预算下最大化人类注意力的价值。**

## 怎么读这句话

- 被最大化的是**人类注意力的价值**，不是请求的价值，也不是被满足的请求数量或响应速度。
- Hozo 代表人的注意力利益：在用户声明的 Frame / 窗口 / 预算下，决定是否、何时、以什么形式占用注意力。吸收、打回、延后和代行都是手段，不是目标。
- 请求方自述的“紧急”“不可逆”“只要十秒”只是输入，不是判断依据。`v_i` 由 Hozo 估，不由请求方自评。
- “未到窗口时尽量不打扰”是**默认策略**，不是全部目标。高价值或时效性足够的请求可以走已实现的 **urgent override**，提前交付；`never` 永远不被越过。
- Hozo 是**非排他**的注意力投放面：人随时可以绕过它直接投入注意力。但这不等于可以少承诺能力——已启用 source 的请求必须能进入、被判断、被回执；适配缺口不是收窄范围的理由。

## 三个维度

| 维度 | 做什么 | 例子 |
|---|---|---|
| **分配** | 哪些请求占用人的注意力，何时、多少 | 窗口、预算、优先级、urgent |
| **转化** | 让一个请求少占用或不占用注意力 | 吸收、合并、预备、压缩、自愈放行 |
| **优化** | 改变下一次的请求分布与规则 | 源侧整形、帧重切、阈值与模板、judge 校准 |

只有 **优化** 带复利。多 Agent 的审批、澄清、阻塞提问是 Hozo 要管理的一类 `AttentionRequest`，不是 Hozo 之外的另一种产品；它们同样经过分配，而不是默认“立刻弹出”。

## A_attn 与确定性边界

- **A_attn** 是判断、预备与分配层：Judge + Prepare + allocation，负责“此时值不值得打扰、给什么形式”。
- 确定性状态机只负责执行与回执：提交、等待、超时、幂等、`submitted → succeeded / cancelled / unconfirmed`。它不能替代 A_attn 的价值判断。
- **模型就绪是 A_attn 的前置门**：只有 Judge 与 Prepare 都配置为可用的真实 LLM（非 mock、key 存在）时，A_attn 能力才启用。否则 effective autonomy 为 0，**也不做确定性窗口 / 优先级 / 合并 / escape 路由**：所有请求一律 `accept` / `now` / `surfaced` 交人（reason `A_attn unavailable: judge/prepare not configured`）。
- 确定性规则可以处理机制、幂等、预算和硬边界（例如 `never`），不能估计语义价值；不存在可替代 Judge 的确定性短语分类器。
- “先可见、后给答案” / “秒出原始问题”是 urgent 或 accept/now 之后的**交付体验**，不是跳过分配的许可证。普通请求在窗口外仍可等待；urgent 是 allocation 的一个结果，不是独立于 Hozo 的通道。

## 源侧与协议

- 交互式 coding agent 的提问、审批和回复，是源侧能力缺口：Hozo 需要看见它们、把答复原路写回并拿到回执。这是“转化”的改进，不是产品定位的改变。
- `workbench-ask-protocol` 这类 Skill 是对 `A_ext` 的源侧整形，属于“优化”维度；它只是 prompt 约定，不能当作可依赖的硬约束。
- LSP 类比只在一件事上成立：如果外壳（N）× source（M）各自写适配，成本是 N×M；把请求、答案、取消、已解决、超时、回执、能力协商收进一个**共享 canonical contract**，外壳只消费这个契约，才可能走向 N+M。要成为行业协议，还需要 source 方采用（或复用 MCP 等现成协议）；在此之前 Hozo 仍要为每个 source 写 adapter。**不要先写大标准，再希望别人来适配。**
- 每种 source 应诚实声明自己的能力层级：只读 / approval / question / reply。扩大能力不能以抬高用户接入门槛为代价；先做低门槛的渐进增强。

## 常见误读

| 误读 | 正确理解 |
|---|---|
| “多开 Agent 的摩擦这么高频，Hozo 应该改成即时决策工作台” | 高频日常请求仍是一等输入，但仍要经过 Frame、窗口、预算与 A_attn 的分配。 |
| “拆掉 A_attn，用确定性状态机 / 白名单就够” | 状态机是执行层；没有 A_attn 就无法判断注意力价值，现行规则下也只能全部交人，不做确定性窗口路由。 |
| “窗口是用户能不能动手的权限” | 窗口只是 A_attn 的排期；用户始终有 Now 权（Pull now / resurface），且可撤销、留账。 |
| “Hozo 的目标就是尽量少打扰” | 目标是在预算 B 下最大化人类注意力的价值；少打扰是默认手段，urgent 是允许的例外。 |
| “所有待审批 / 待回答都应 0ms 首屏” | 只有分配结果为 urgent 或 accept/now 的请求如此；“秒出”不是绕过分配。 |
| “urgent 只是设计态” | 已经实现：`router` 的 urgent override → `allocation.urgent` → `delivery.kind=urgent`；默认开启，可关闭。`never` 不受影响。 |
| “没有模型时可以回退到确定性分类 / 窗口规则” | 现行规则是全部 `accept / now / surfaced` 交人，不做确定性窗口、优先级、合并或 escape 约束。 |
| “写了 ask-protocol Skill 就等于有了通用协议” | Skill 是软约定；协议需要版本、能力协商、稳定身份、答案类型、取消 / 超时 / resolved、回执与采用方。 |

## 提议或评审时先回答

1. 这项改动改善的是分配、转化还是优化？对 `v_i`（人的注意力价值）和 `c_i`（注意力 / 再入成本）的预期影响是什么？
2. 它是否仍尊重 Frame、窗口、预算、urgent 与 `never`？有没有把“立即”当成默认或无条件的展示？
3. A_attn 的角色是否保留？没有真实 Judge + Prepare 时如何退化？状态机是否被误当成判断层？
4. 用户和 source 的接入成本增加多少？有没有把 source 特性做进外壳，从 N+M 退回 N×M？
5. 证据和验收是什么？验收是否只测了响应速度 / 回执，而没测注意力价值与分配边界？

更完整的评审视角见 [QUALITY-GATES.md](QUALITY-GATES.md)。
