# Hozo 理念对齐

> 一页纸速读。完整模型见 [ATTENTION-CHARTER.md](ATTENTION-CHARTER.md)，当前实现见 [ARCHITECTURE.md](ARCHITECTURE.md)，操作见 [USER-GUIDE.md](USER-GUIDE.md)。评审 issue / PR 前先读这一页。

**核心：外部世界负责申请注意力请求，Hozo 负责在注意力预算下最大化人类注意力的价值。**

**完整回路：** Hozo 是用户为外部 Agent/工具提供的注意力入口，也是用户决定回到来源的出口：**Source → Hozo → 用户（若值得用户投入；否则 Hozo 按 Frame 自主/有界处理）→ Hozo → Source**。只给出推荐或「收下（仅本地）」没有完成回路；值得用户投入的决策必须经真实来源通道回传。各来源当前回传能力与缺口见 [注意力回路](DECISION-LOOP.zh-CN.md)。

## 怎么读这句话

- 被最大化的是**人类注意力的价值**，不是请求的价值，也不是被满足的请求数量或响应速度。
- Hozo 代表人的注意力利益：在用户声明的 Frame / 窗口 / 预算下，决定是否、何时、以什么形式占用注意力。吸收、打回、延后和代行都是手段，不是目标。
- 请求方自述的“紧急”“不可逆”“只要十秒”只是输入，不是判断依据。`v_i` 由 Hozo 估，不由请求方自评。
- “未到窗口时尽量不打扰”是**默认策略**，不是全部目标。只有 A_hozo 以具体证据判定需要立即处置的请求才可以走 **urgent override** 提前交付；请求自述的时效、不可逆或传输截止不是依据。`never` 永远不被越过。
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
- **模型与 Frame 就绪是 A_attn 的前置门**：只有 Judge 与 Prepare 都配置为可用的真实 LLM（非 mock、key 存在）时，且 Frame 已定义（不是首装占位）时，A_attn 能力才启用。否则 effective autonomy 为 0，**也不做确定性窗口 / 优先级 / 合并 / escape 路由**：源事件只以 `request_received` + `held` 记录，不产生 allocation、prepared、delivery 或注意力卡片（reason `Hozo not ready: judge/prepare not configured` 或 `Hozo not ready: first-run frame not defined`）。阻塞来源请求（DSH approval/question、Claude PermissionRequest、Claude AskUserQuestion 提问、Codex app-server 审批与结构化提问请求）不被认领，直接留在来源原生界面（`handled:false` / 无权限决策），也不写账本。就绪后每个 daemon tick 推进有限批次：新 held 项先由 Judge/Prepare 评估并保存为 `held_eval`，随后自动释放进正常生命周期（复用已存 Judge、释放时重算 allocation，写 `allocation`/`distinction`/prepared/`held_release`）；旧版 `A_attn unavailable` 记录通过追加新 revision + `held_transition`（from `legacy_unavailable`，by `a_hozo`）收编，旧事件不改写；评估/收编失败会追加 `held_transition`（outcome `needs_repair`），该项退出 held 并以可见的异常记录（needs-repair）呈现，而不是隐藏或无限滞留。未就绪时重复投递同一 held id 不会自动分配；显式释放/归档接口仍保留。
- 确定性规则可以处理机制、幂等、预算和硬边界（例如 `never`），不能估计语义价值；不存在可替代 Judge 的确定性短语分类器。
- **Frame 边界由 Judge 语义判定**：Judge 输出结构化的 `boundary`（never/outOfScope/notManaged）与 `boundaryItem`；分配按它执行，字面命中仍保留为安全兜底。写账本前判定为 notManaged 的请求不产生请求记录；daemon 的非阻塞路径（Claude 普通 hook、source pull、sentinel）现在先 Judge 再写账本：Claude 普通 hook 的请求先持久化到 pending-judge 队列（HTTP 响应不等待 Judge，保留 receivedAt），source pull/sentinel 在 tick 预判，notManaged 不落任何 ledger 记录。阻塞来源决策（DSH approval/question、Claude PermissionRequest、Claude AskUserQuestion 提问、Codex app-server 审批与结构化提问请求）本来就要等 Judge，现在也先 Judge：notManaged 时交回来源（handled:false / 不返回权限决策）且不产记录。仅 DSH turn_end 突发合并仍先落临时候选（需要 anchor 与判官期间的合并）；迟到的 notManaged 覆盖为 reject/absorbed、不写 prepared（记录保留审计）。
- “先可见、后给答案” / “秒出原始问题”是 urgent 或 accept/now 之后的**交付体验**，不是跳过分配的许可证。普通请求不在当前窗口内时仍可等待；urgent 是 allocation 的一个结果，不是独立于 Hozo 的通道。
- **决策充分性（M10）**：需要决定的请求由 Judge 先判依据是否充分。M10 判定与本地自补对所有 Frame 生效，不由 Frame 预设、能力授权、事件名或来源类型预判；充分→按既有权限处理；不足但 Hozo 可用自己的账本/来源事实补→最多一次有界本地自补后再判；只有来源能补→打回来源并说明方法论、缺失依据与影响。自动回源是一个受独立门控的副作用：需要 A_hozo 的语义/证据判决（可信 Judge、缺失依据与影响非空）、来源通道能带内反馈、真实来源回执，以及 Frame 显式能力授权 `m10.source_return`（`capabilityGrants` 字段）；`general` 预设模板默认带该授权，旧 general 无字段仍按预设默认，`work` 等手写/具体 Frame 默认无授权、显式授予才开启；永不自动 allow/execute。分析后仍有 >=2 条合理路径→给用户路径、影响、推荐与依据，由用户确认（`value_tradeoff` 即使已授权也永不自动回源或自动动作）。不得机械拒绝或替用户做价值裁决。纯状态同步在授权下只作本地记录，不伪装成决定。
- **声明式结束与交付声明可信度**：`turn_end` 等声明完成仍是外部注意力请求，但来源自述（如 DSH `turn_end` 的 `reason=completed`、文字里的“已完成 / 测试通过 / 已交付”）和传输 `completed` 都不等于已验证交付，也不是来源回执。Judge 可输出可选 `claimAssessment`（`asserted` 只复述来源声称什么：completed/partial/failed/status_only；`basis` 取 `source_assertion`（只有来源自述；默认；无法核实时用它）、`context_evidence`（该请求提供的来源文本/摘要中逐字可核对的原文片段确实支持，非独立验收）或 `contradicted`（逐字来源证据与声明矛盾））；`context_evidence`/`contradicted` 必须有非空 `evidenceRefs` 原文片段，伪造/指针 ID/请求 id/请求外字符串一律不能作为证据，写入与读模型两侧共用 fail-closed 校验并降级为 `source_assertion` 或省略；schema 拒绝未知字段/非法结构；自由文本 `note` 仅作审计、不进入卡片主读区。它是语义呈现 / 审计信息，不改变 class/M10/urgency，不被路由、动作、回源或回执消费，不新增自动核实、自动回复或写回。旧请求缺失该字段时不显示；真实来源回执仍只来自已确认的 resolution receipt，Hozo 不做独立验收。

## 源侧与协议

- 交互式 coding agent 的提问、审批和回复，是源侧能力缺口：Hozo 需要看见它们、把答复原路写回并拿到回执。这是“转化”的改进，不是产品定位的改变。
- `workbench-ask-protocol` 这类 Skill 是对 `A_ext` 的源侧整形，属于“优化”维度；它只是 prompt 约定，不能当作可依赖的硬约束。
- LSP 类比只在一件事上成立：如果外壳（N）× source（M）各自写适配，成本是 N×M；把请求、答案、取消、已解决、超时、回执、能力协商收进一个**共享 canonical contract**，外壳只消费这个契约，才可能走向 N+M。要成为行业协议，还需要 source 方采用（或复用 MCP 等现成协议）；在此之前 Hozo 仍要为每个 source 写 adapter。**不要先写大标准，再希望别人来适配。**
- 每种 source 应诚实声明自己的能力层级：只读 / approval / question / reply。扩大能力不能以抬高用户接入门槛为代价；先做低门槛的渐进增强。
- 通用只读 JSON/JSONL 来源（含 Source Bridge）没有原生审批/回复协议：来源 `options` 优先；来源未提供 options、且最新 Judge 判定 `value_tradeoff` 并给出 ≥2 条 M10 路径时，Hozo 可把自身路径作为可回传选择。只有来源配置本地 `reply.path`、来源启用、卡片到期且 Owner 显式点击时，才写入本地 append-only 回复文件并记 `bridge.choice`/`submitted`/`verbLabel`（无来源回执），不授权执行、不拦截原生审批，也不自动回写。没有发起方 ack 就不是确认；等待超时不是拒绝。原生来源的 M10 回传、无回传来源、无用户介入时的显式结果等缺口见 [注意力回路](DECISION-LOOP.zh-CN.md)。
- Claude Code 的提问当前经 `PreToolUse` + `PostToolUse`（matcher 仅 `AskUserQuestion`）HTTP hooks 接入：Hozo 只在用户提交完整答案后返回 `updatedInput`（保留原 questions，附加按问题原文索引的 answers）；超时、取消或无效输入不返回 hook 决定，由 Claude 原生流程接管。`submitted` 不等于成功：只有同一进程收到匹配 `session_id + tool_use_id` 且 `tool_response.answers` 完全一致的 `PostToolUse`（活跃回答映射在 5 分钟证据窗口内不被通用 30 秒 sweep 超时；TTL 清理或重启后不再升级），才记录来源工具已带答案执行；这不等于显式审批 ack、模型采纳答案或任务完成。非交互 `-p` 需要 permission host，subagent 不可用；capability matrix 如实标注这些宿主限制与只证明工具执行的静态证据类型。
- Codex 当前覆盖 attach-only 共享 app-server 的审批、结构化提问与回复三个切片（回复为 partial）：Hozo 只附着到已在运行的 Codex shared app-server（不启动/停止/重启 daemon、updater 或插件；附着 initialize 显式声明 `experimentalApi:true` 以接收实验性 server requests，未知请求仍 defer 给原生/其他客户端，不自动响应）。审批仅认领 command/fileChange 两类；用户显式 allow-once/reject 才写 `accept`/`decline`，从不自动批准/拒绝/回答或为了超时自动 decline。多客户端（含 Codex 原生 TUI）共享同一请求，先回答者生效；`serverRequest/resolved` 只表示来源清除了 pending（可能由其他客户端先答或回合清理），不是成功；只有匹配的 `item/completed` 状态才结算（Hozo accept+completed = 来源执行了已批准项，不代表任务完成；Hozo decline+declined = 来源拒绝了该操作；相反/失败/未确认都记非成功）。等待长命令期间不被 30 秒通用 sweep 超时，但有明确的 outcome TTL 与连接断开/来源停用清理；显式 `submitted` 只在写回成功后记录且不带成功回执；重启后旧 `submitted` 会在 daemon 启动/首次 tick（以及通用 sweep 超时）终态化为 `timeout` + `codex-outcome-unconfirmed` 回执，关闭卡片并解除归档阻塞，不会被升级成功或当作已批准（即使 Codex 源后来停用/未附着）。结构化提问仅认领可见、非 secret、带选项的 `item/tool/requestUserInput`：`isSecret:true` 或非法结构 fail-closed 不认领/不显示/不回答；需要来源 Plan 模式（发起回合的客户端声明 experimentalApi 并使用 plan 协作模式）或 Default 模式开启 `default_mode_request_user_input`，Hozo 无法静态确认也不修改 Codex 配置/模式/回合；每题单答，仅 `isOther:true` 时允许自定义文本；没有 quick-grant，问题从不被 actionGrants/M10 自动回答。用户显式完整回答后只写回同一 JSON-RPC id 并在写成功后记 `submitted`（verb `answer`、by `user`、无答案文本的 `choice`、无回执）；Codex 对提问不发出 `item/completed`，`serverRequest/resolved`/回合结束/断开/来源停用/daemon 关闭/明确 outcome TTL/重启都只能终态化为 `timeout` + `codex-answer-unconfirmed` 或 `returned_to_source`（`codex-question-cleared`/`codex-answer-not-submitted`/`codex-connection-lost`），绝不声称答案被采用、模型已使用或任务成功；答案文本不进入 ledger/summary/evidence/日志/错误。真实 host 会在下一轮模型输入中携带答案（host 级消费），但 Hozo 运行时通常看不到，因此产品仍只记未确认。重启后旧 `submitted` 提问与未决提问请求分别终态化为未确认/退回来源，关闭卡片并解除归档阻塞。Codex 回复（partial）同样以显式用户动作为前提：只有真实 transcript 回合结束卡（task_complete / turn_aborted）是回复目标；从 rollout `session_meta.payload.id` 映射真实 threadId（旧卡无此字段时只用已附着线程的唯一 sessionId 映射，找不到/歧义 fail-closed），绝不 `thread/start`，只对既有线程回复；未加载线程仅用 `thread/resume` 加载/订阅。发送前只用只读 `thread/read` 确认空闲；活动回合（或无法确认）直接拒绝，因为 Codex 0.179.0 对活动回合的 `turn/start` 会把输入并入当前回合而不是报错——Hozo 不 steer、不排队、不把 `clientUserMessageId` 当幂等键，空闲读取与 `turn/start` 之间也无法原子化。持久 `codex_reply` 记录 `submitting → running → succeeded` 仅在匹配 threadId+turnId 的真实 `turn/completed` 状态 completed 时成立（只证明回合结束，不代表交付、验证或模型采纳）；failed/interrupted 回合记 failed；超时、断连、daemon 关闭/重启、发送中来源停用、未知状态或返回的 turnId 在请求前已存在（输入被并入活动回合）都记 `unconfirmed` 且永不自动重试；只有已证明未发送的失败可由用户显式用同一 replyId 与正文重试；同文本重复点击幂等、同 item 一条记录、同线程进行中拒绝。真实 host E2E 覆盖了这条链路；独立回执仍未实现。矩阵将 Codex 审批、提问与回复都标为 partial，且只在 daemon 报告实时附着时标为可用（socket 存在不等于已连接）。

## 常见误读

| 误读 | 正确理解 |
|---|---|
| “多开 Agent 的摩擦这么高频，Hozo 应该改成即时决策工作台” | 高频日常请求仍是一等输入，但仍要经过 Frame、窗口、预算与 A_attn 的分配。 |
| “拆掉 A_attn，用确定性状态机 / 白名单就够” | 状态机是执行层；没有 A_attn 就无法判断注意力价值。未就绪时源事件先暂存（held），不做确定性窗口路由，也不会自动变成“现在处理”。 |
| “窗口是用户能不能动手的权限” | 窗口只是 A_attn 的排期；用户始终有 Now 权（Pull now / resurface），且可撤销、留账。 |
| “Hozo 的目标就是尽量少打扰” | 目标是在预算 B 下最大化人类注意力的价值；少打扰是默认手段，urgent 是允许的例外。 |
| “所有待审批 / 待回答都应 0ms 首屏” | 只有分配结果为 urgent 或 accept/now 的请求如此；“秒出”不是绕过分配。 |
| “urgent 只是设计态” | 已经实现：仅当 A_hozo 输出证据化 `urgency.immediate`（`urgency.evidence` 非空）时，`router` 才产生 `allocation.urgent`（依据记入 `urgentBasis`）→ `delivery.kind=urgent`；deadline 类、irreversible、来源阻塞或传输截止本身都不自动紧急。`never` 不受影响。 |
| “没有模型时可以回退到确定性分类 / 窗口规则” | 不。没有可用 Judge/Prepare 或 Frame 未定义时，源事件只暂存、不产生注意力，不做确定性分类、窗口、优先级、合并或 escape 约束。 |
| “写了 ask-protocol Skill 就等于有了通用协议” | Skill 是软约定；协议需要版本、能力协商、稳定身份、答案类型、取消 / 超时 / resolved、回执与采用方。 |
| “Hozo 只要给出推荐 / 点本地收下就算处理完成了” | 不是。推荐与本地动作没有把用户选择送回来源；值得用户投入且有回传通道的决策必须完成 Source→Hozo→用户→Source 回路。没有回传通道的来源保持诚实只读/本地，缺口已登记。 |

## 提议或评审时先回答

1. 这项改动改善的是分配、转化还是优化？对 `v_i`（人的注意力价值）和 `c_i`（注意力 / 再入成本）的预期影响是什么？
2. 它是否仍尊重 Frame、窗口、预算、urgent 与 `never`？有没有把“立即”当成默认或无条件的展示？
3. A_attn 的角色是否保留？没有真实 Judge + Prepare 时如何退化？状态机是否被误当成判断层？
4. 用户和 source 的接入成本增加多少？有没有把 source 特性做进外壳，从 N+M 退回 N×M？
5. 证据和验收是什么？验收是否只测了响应速度 / 回执，而没测注意力价值与分配边界？

更完整的评审视角见 [QUALITY-GATES.md](QUALITY-GATES.md)。
