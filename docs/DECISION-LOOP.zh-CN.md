# 注意力回路：Source → Hozo → 你 → Source

Hozo 是用户为 Agent 与工具提供的**注意力入口**：请求从来源进入 Hozo；A_hozo（Judge + Prepare + 分配）按用户的 Frame、窗口、预算与自主性判断这条请求是否值得占用用户的注意力。值得时，Hozo 预备决策，并把用户明确选择的结果通过真实通道回传给来源；不值得时，Hozo 保护用户的注意力，按 Frame 处理，而不是打断用户。

**仅本地收下不是决策回传。** 这条回路的价值不是通知，也不是一条本地「收下」记录；而是从来源向用户提问、到用户明确选择、再回到真正需要该选择的来源的完整路径。

![Hozo 注意力回路](assets/attention-loop.zh-CN.svg)

## 回路的五个步骤

1. **Source → Hozo**：Agent、工具或来源提交 `AttentionRequest`，包含摘要、证据以及在具备时的结构化选项。原生来源使用自己的 hook/协议；通用 JSON/JSONL 来源可使用 Source Bridge。
2. **Hozo 判断并分配**：Judge/Prepare 与分配依据 Frame 和预算决定请求的类别、优先级、形式与时机。决策请求还会得到决策充分性（M10）判断。Judge/Prepare 或 Frame 未就绪时，非阻塞事件只会暂存，不会变成虚构的注意力卡片；阻塞式原生请求留在来源原生界面。
3. **值得你投入吗？** 如果 A_hozo 判断不值得占用你的注意力，请求会在你的 Frame 与有界权限内被吸收、延后、打回或其他方式处理，不打断你。这不等同于 Hozo 可以静默执行任意 Agent 工作：执行/副作用能力仍有各自的授权与回执。
4. **值得时你参与决定**：Hozo 呈现预备好的上下文、选项、影响、风险与推荐。选择权在你：选择一条路径不等于把推荐当作自动决定；「仅本地收下」也永远不表示你选择了某项。
5. **Hozo → Source**：用户明确选择后，Hozo 通过来源的回传通道返回结果，并如实记录回执状态。原生审批/提问/回复使用来源协议；可回传的通用来源会收到本地答案记录，由发起方桥接读取。`submitted` / 未确认绝不能显示为来源已确认回执，也不能显示为工作完成。

## 哪些选择可以回传

对具备回传能力的通用来源，支持两类选择：

- **来源提供的 `options`**：来源知道每个选项的含义，优先采用。
- **A_hozo M10 路径**：来源未提供选项、且最新 Judge 判定为 `value_tradeoff` 并给出至少两条路径时，Hozo 自己的路径会在到期卡片上变为可选。答案记录 `optionSource: "hozo.m10"`、`label`、`description`（路径影响）与 `recommended`（仅为推荐，绝不等于自动决定）。

两者同时存在时来源选项优先，不会混用。Hozo 生成的路径 id 是内容寻址的：如果之后的 Judge 替换了路径，旧 id 的新点击会 fail closed；已经记录答案的幂等重试仍可成功。选择只在具备回传通道的来源且卡片到期时显示；带选择的请求不会与其他请求合并，保持每个答案可定位。

## 当前的回传通道

| 来源 | 用户参与 | 回传通道 | 回执 / 限制 |
|---|---|---|---|
| Claude Code | PermissionRequest / AskUserQuestion / Stop 家族卡片 | 原生 hook 响应；Stop 家族卡片经受保护 CLI 回复 | 只有匹配证据时才记来源确认；提问答案采用与回复交付仍可能未确认；详见 [USER-GUIDE](USER-GUIDE.md) 与 [ARCHITECTURE](ARCHITECTURE.md) |
| DSH | 审批 / 提问 / 回合结束回复 | 按需启用的 DSH 宿主插件（回复走 `sessionController.prompt`） | 持久来源 ack / 回合结果；不代表工作完成 |
| Codex | 仅附着的审批、结构化提问、transcript 回合结束回复 | 共享 app-server JSON-RPC；仅对空闲既有线程 `turn/start` | 部分支持；提问答案采用未确认；审批/回复结果只证明关联宿主事件实际证明的内容 |
| 通用 JSONL / Source Bridge | 到期卡片上的来源选项或 A_hozo M10 路径 | 本地追加回复文件（`reply.path`）；Source Bridge MCP `hozo_wait_for_decision` / CLI `wait` | `bridge.choice` 为 `submitted`：已写入本地、发起方未确认；尚无 agent ack 或原生来源回执 |
| AgentOS | 只读交接 | 无（没有公开写回 API） | Hozo 显示交接说明，不伪造按钮 |
| 只读 transcript / 自定义只读来源 | 仅本地决策辅助，除非同时具备回复通道 | 无 | 不是完成回路；Hozo 不伪造写回 |

通用协议、本地文件语义与当前限制见 [Source Bridge README](../integrations/hozo-source-bridge/README.md)。

## 同类缺口（如实跟踪）

- **原生来源尚未普遍接住 Hozo 生成的路径。** Claude Code、DSH、Codex 可以回传来源原生问题的答案，部分卡片也有自由文本回复；但 A_hozo 生成的 M10 路径目前只在可回传的通用来源上可选。原生 Hozo 决策回传契约仍是开放项。
- **「Hozo 没有让用户介入」还没有显式结果回传给等待的 Agent。** Hozo 吸收、延后或忽略一条等待答案的请求时，通用 Source Bridge 目前要等到超时才结束；`hozo_wait_for_decision` 超时只表示「还没有答案」，不是拒绝，也不是自主结果。显式的“无需用户注意力 / 已延后”结果尚未实现。
- **通用回传没有发起方 ack。** 本地回复文件记录 Owner 的选择，但请求方 agent 不会确认已读；因此 `submitted` 永远不会升级为来源回执。这是有意的边界，不能在文案中掩盖。
- **决策链的关联与刷新尚未实现。** 关于同一决策的后续状态汇报，可能从另一来源再次进入（例如原 agent 决策仍挂起时又来了 DSH `turn_end`）。Hozo 现有的合并只覆盖同源、精确摘要/session 的 burst；没有跨来源的决策键、后续/替代关系，也不会在相关卡片或通道变化后自动刷新 prepared。因此后续卡可能再次以「需要你」出现且文案已过时，或在来源没有结构化回传通道时显示看似可选的静态文字。计划：可选的 `relatedTo`/`decisionKey` 提示、A_hozo 关系判断、链级展示与计数、相关变化触发失效/重算，以及对无通道来源不呈现伪可操作选项。
- **没有回传通道的来源仍是本地处理。** AgentOS 与只读 Feed 无法接收用户决定；Hozo 如实记录/显示状态，而不提供无法完成回路的操作按钮。
- **通用回复文件是本地 outbox，不是加固的通道。** 仅受文件系统保护、单用户、无鉴权；应视为敏感本地数据。Source Bridge 尚未发布 npm，也未在第三方 MCP 宿主验收。
- **推荐不是决定。** A_hozo 可以推荐路径，但价值取舍仍由用户选择；Hozo 不会把推荐变成自动回传。

## 从这条回路推出的设计规则

- 每个来源集成都应声明自己是否有真实回传通道、能提供哪种证据；能力矩阵与回执仍是单一真源。
- 用户可见的「选择」只有在能把明确选择送回所属来源时才算完成；UI 不得把仅本地动作表现成回答了来源。
- 「是否值得用户投入」与「来源还需要知道什么」是两道门：前者由 A_hozo 决定，后者由来源动作协议与回执规则决定。
- 超时、取消、无法回传与未确认交付都是可见结果，永不显示成功。

## 相关

- [理念对齐](ALIGNMENT.md) · [注意力宪章](ATTENTION-CHARTER.md) · [架构](ARCHITECTURE.md) · [用户指南](USER-GUIDE.md)
- [Source Bridge / MCP](../integrations/hozo-source-bridge/README.md) · [Magpie 网关指南](MAGPIE-GATEWAY.md) · [真实演示](demo/README.md)
- [English](DECISION-LOOP.md)
