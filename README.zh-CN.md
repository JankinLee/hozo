[English](README.md) | 简体中文

# Hozo（惑作）

[![CI](https://github.com/JankinLee/hozo/actions/workflows/ci.yml/badge.svg)](https://github.com/JankinLee/hozo/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/JankinLee/hozo?include_prereleases&label=release)](https://github.com/JankinLee/hozo/releases)
[![License](https://img.shields.io/github/license/JankinLee/hozo.svg)](LICENSE)
[![Source Bridge / MCP](https://img.shields.io/badge/MCP-Source%20Bridge%20preview-3f56d6)](integrations/hozo-source-bridge/README.md)

> **Hozo 是一个本地优先的注意力管理器。** 外部世界负责申请注意力请求，Hozo 负责在注意力预算下最大化人类注意力的价值：决定哪些内容值得占用你的注意力、何时呈现，以及以什么形式呈现。

Hozo 位于“请求你注意的人、智能体与工具”和“你有限的注意力”之间。来源提交注意力请求后，Hozo 会读取你的 **Frame（帧）**——目标、边界、时间窗口与预算——借助 LLM Judge 和准备好的上下文进行判断，并记录请求应当被接受、延后、打回还是吸收。重要决定会带有上下文与证据，而不是一条未经处理的原始通知。

Hozo 也是**你的 Agent 与工具的注意力入口——也是你的决定回到它们的出口**：来源提出问题；A_hozo 判断是否值得占用你的注意力；值得时，Hozo 预备决策，并把你的明确选择回传给来源；不值得时，Hozo 按你的 Frame 处理而不打断你。仅本地的「收下（仅本地）」不是完成回路。

当前是早期**公开预览版**（优先支持 Windows 桌面端）。它尚未达到生产级加固，也不是通用智能体框架或模型路由器。

**真实演示：** [Claude Code 权限请求 → Hozo → 来源回执](docs/demo/README.md)——Magpie 路由模型，Hozo 路由注意力。含 2 分钟旁白视频、真实界面截图与 ledger 证据。

**最新公开版本：** [v1.1.0](https://github.com/JankinLee/hozo/releases/tag/v1.1.0)。下文标注“主线预览”的内容可能新于该二进制。

## 回路：Source → Hozo → 你 → Source

![Hozo 注意力回路](docs/assets/attention-loop.zh-CN.svg)

1. **Source → Hozo**：Agent 或来源提交注意力请求，带上下文以及（具备时的）结构化选项。原生来源使用自己的 hook/协议；通用 JSON/JSONL 来源可使用 Source Bridge。
2. **Hozo 判断并分配**：A_hozo（Judge + Prepare + 分配）依据你的 Frame、窗口、预算与自主性决定请求是否值得占用你的注意力。需要你的决策会得到足以决策的简报：选项、影响、风险与推荐。
3. **只在值得时让你参与**：如果决策不值得占用你的注意力，Hozo 会把它留在你的注意力桌面之外，在有界权限内按你的 Frame 处理。值得时，你做出明确选择；推荐不会替你决定，「收下（仅本地）」也永远不表示你选择了某项。
4. **Hozo → Source**：你的明确选择通过来源的真实通道回传，并如实记录回执状态：原生审批/提问/回复走对应来源协议；可回传的通用来源使用本地答案记录，由 Source Bridge 的 `hozo_wait_for_decision` / `wait` 读取。`submitted`/未确认记录绝不显示为来源回执或已完成工作。

**仅本地的「收下」不是决策回传。** 对可回传的通用来源，选项可以是来源提供的 `options`，也可以是来源未提供选项时 Hozo 自己生成的 A_hozo M10 路径。各来源回传矩阵与仍未补齐的缺口（原生来源的 M10 回传、无用户介入时的显式结果、发起方 ack）见 [注意力回路](docs/DECISION-LOOP.zh-CN.md)。

![Hozo 展示已预备的 Claude Code 权限请求](docs/demo/screenshots/01b-blocked-details.png)

## 主线上有什么新内容（预览）

- **双向 Source Bridge + MCP（0.2.0 预览）** — `hozo_request_attention` 提交请求；`hozo_wait_for_decision` / CLI `wait` 从本地回复文件读取 Owner 的明确选择。`options` 可选：可回传来源既可使用自己的选项，也可接收 Hozo 生成的 A_hozo M10 路径。这是本地 outbox（`submitted`、发起方未确认），不是原生审批，也不是已验证来源回执。
- **A_hozo 价值路径可以回到来源** — 对可回传通用来源的到期卡片，若 `value_tradeoff` 请求没有来源选项，Judge 的 M10 路径会显示为按钮；答案记录 `optionSource: "hozo.m10"`。来源选项优先；旧路径会 fail closed。[Source Bridge README](integrations/hozo-source-bridge/README.md)。
- **Magpie Agent 插件** — [JankinLee/magpie-agent-hozo](https://github.com/JankinLee/magpie-agent-hozo) 让 Magpie 通过网关管理 Hozo 的 Judge/Prepare 模型配置。它不是 Source，不接触注意力数据。已在真实 Magpie 0.1.8185 的 CLI 与 Agents UI 上验证；npm 与插件市场发现尚未完成。
- **社区入口** — [Issues](https://github.com/JankinLee/hozo/issues/new/choose) 下有自愿的 macOS 首跑反馈与来源适配器提案表单；不收集遥测。

## 当前快照包含

- **Frame → 判断 → 准备 → 分配**：由用户定义边界和注意力窗口；使用 LLM Judge/Prepare；生成六行决策理由与可读的结论。
- **本地可检查账本**：每个请求、判断、分配、区别/准备好的上下文、用户操作与回执都会追加到本地 JSONL 账本。无遥测、无云同步。
- **来源集成**
  - **DSH**：接收会话事件以及真实的审批/问题，并通过按需启用的宿主插件提供**真实回复**（DSH `sessionController.prompt`、幂等请求 ID、与回合结束绑定的回执）。
  - **Claude Code CLI**：接入 hooks/transcripts，并通过带保护的无头 `claude.exe --resume` 会话提供**真实回复**；使用显式权限参数并验证结果。AskUserQuestion 提问可经 `PreToolUse`/`PostToolUse` hooks（matcher 仅 `AskUserQuestion`）回答：只有用户提交完整答案后 Hozo 才返回答案；同一进程收到匹配 `session_id + tool_use_id` 且 `tool_response.answers` 完全一致的 `PostToolUse` 才记录静态证据 `tool-executed`（来源工具带这些答案执行，不代表显式审批 ack、模型采纳答案或任务完成）。
  - **Codex（审批 + 结构化提问 + 回复切片）**：只读 transcript 观察，加上只附着（attach-only）共享 app-server 的卡片。审批（`item/commandExecution/requestApproval` / `item/fileChange/requestApproval`）：用户显式「允许一次 / 拒绝」映射为 `accept` / `decline`，只由匹配的 `item/completed` 结果结算（`serverRequest/resolved` 单独不算成功）。结构化提问（`item/tool/requestUserInput`，Plan 模式或 Default 模式开启 `default_mode_request_user_input`）：只认领可见、非 secret、带选项的问题；用户显式回答（一个选项，或仅在来源设置 `isOther:true` 时输入自定义文本），Hozo 把 `{answers:{questionId:{answers:[value]}}}` 写回同一 JSON-RPC id。Codex 对提问不发出 `item/completed`，所以 Hozo 只记 `submitted`，随后以未确认的 `timeout`（`codex-answer-unconfirmed`）或 `returned_to_source` 终态化——绝不声称答案被采用或任务成功。Hozo 从不启动/停止 Codex daemon、不修改 Codex 配置/模式、不自动回答；`isSecret` 问题不认领。回复（`reply` 部分支持）：只对真实的 Codex transcript 回合结束卡（`task_complete` / `turn_aborted`）可回复；Hozo 把 rollout `session_meta.payload.id` 当作 app-server `thread.id`（没有该字段的旧卡片需要已附着线程的唯一 `sessionId` 映射，否则 fail-closed），要求来源已启用且 Hozo 实际已附着，用只读 `thread/read` 确认线程空闲（仅对未加载的既有线程调用 `thread/resume` 以加载/订阅，绝不 `thread/start`），然后只发送一次用户文本 `turn/start`。Codex 0.179.0 对活动回合的 `turn/start` 会把输入并入当前回合而不是拒绝，所以活动线程必须在发送前拒绝；Hozo 绝不用 `turn/steer`、不排队，也不把 `clientUserMessageId` 当幂等键。持久 `codex_reply` 记录只在收到匹配的 `turn/completed`（`threadId+turnId`，状态 `completed`）时从 `submitting → running → succeeded`；`failed`/`interrupted` 回合记为失败；超时、连接断开、daemon 关闭/重启、发送中停用来源、未知状态或返回的 turn id 在请求前已存在，都记为 `unconfirmed`，永不自动重试。只有已证明在回合开始前失败的记录（未附着、来源禁用、线程活动、映射/读取失败、turn/start 被显式 RPC 拒绝）才可由用户显式用同一 `replyId` 和同一正文重试。`succeeded` 只表示新回合结束，不代表任务已交付、已验证、模型采纳或来源回执。
  - **Source Bridge / MCP（预览）** — 本地 JSONL 桥 + stdio MCP 工具 `hozo_request_attention` 与 `hozo_wait_for_decision`。对可回传的通用来源，Hozo 会把来源 `options` 或自身 A_hozo M10 路径的 Owner 明确选择写回本地回复文件；状态为 `submitted`/发起方未确认，不是原生审批或已验证来源回执。见 [integrations/hozo-source-bridge](integrations/hozo-source-bridge/README.md)。
  - **Magpie Agent 插件** — 通过 Magpie 管理可选 Judge/Prepare 模型配置（[JankinLee/magpie-agent-hozo](https://github.com/JankinLee/magpie-agent-hozo)）；不是 Source，绝不接收注意力事件。已在 Magpie 0.1.8185 CLI + Agents UI 验证。
  - 通用 JSON/JSONL 来源；AgentOS 只读决策交接（不伪造写回 API）。
- **默认信任路径**：完整的 `general` Frame 预设可直接使用，不需要先写完整契约（具体/手写 Frame 不会被改写）。Judge/Prepare 或 Frame 未就绪时，非阻塞来源事件只作为未处理的审计记录暂存——不产生确定性的 `now` 分配、预备草稿或注意力卡片；阻塞式审批/提问留在来源原生界面。就绪后 daemon 以有界批次先经 Judge/Prepare 评估并自动推进到正常生命周期（旧版暂存通过追加 revision + `held_transition` 收编；失败转为可见异常记录）；未就绪时仍可手动归档。
- **有边界的自主性**：0–3 级；只有 Judge 和 Prepare 都配置了可用真实模型时才默认使用 3 级。`actionGrants` 初始为空，因此来源操作仍需按能力显式授权。模型缺失、mock 或无效时，Hozo 能力会被禁用，源事件暂存而不会套用确定性规则。模型配置按用户目录优先（`~/.hozo` 或 `HOZO_HOME`）、安装/exe 目录 fallback 发现；显式 `HOZO_CONFIG` 固定配置路径。
- **校准与学习**：pull-now / ignore / defer / edit / undo 操作会反馈到本地记忆；提供按能力划分的暂缓、提案与复核；不会把记忆作为事实偷偷注入提示词。
- **可观测性与引导**：Today / Outside / Observability / Settings；模型就绪引导（0/2 → 2/2）、Judge/Prepare span、路由原因、成本/延迟/历史。
- **Windows x64 打包**：便携版与 NSIS 安装包；卸载时默认保留本地历史，并提供显式删除数据的选项。
- **macOS arm64 开发者预览**：v1.1.0 发布 CLI + 本地 Web 包（不含 Electron GUI），模型 key 使用环境变量；已在 GitHub-hosted macOS 15 arm64 CI 上运行全量顺序测试、真实 Chrome DOM 测试与首跑 smoke。见 [docs/MAC-PREVIEW.md](docs/MAC-PREVIEW.md)。干净真实 Mac 上的人工首跑、真机交互式 Electron GUI/Keychain/托盘/登录项验证与 Developer ID 签名/公证尚未完成。
- **macOS Electron alpha 构建路径（未发布）**：`pnpm package:mac-alpha` 可构建 ad-hoc 签名的 arm64 `Hozo.app`/zip；macOS CI 校验应用包与签名，并以隔离 HOME 启动打包后的应用、截图并确认 daemon 干净退出。它未做 Developer ID 签名/公证，不在公开发布的 Release 中，也不能替代真机交互式 GUI 验收。见 [docs/MAC-PREVIEW.md](docs/MAC-PREVIEW.md)。

“可用功能与限制”见下方 **已知限制**。以下设计文档面向贡献者：

- [理念对齐](docs/ALIGNMENT.md)——一页纸速读核心与常见误读
- [注意力宪章](docs/ATTENTION-CHARTER.md)——产品边界、价值模型、分配与六行桥接
- [记录模型](docs/RECORD-MODEL.md)——Distinction / Decision / Log
- [帧与差异](docs/FRAME-AND-DIFF.md)——运行时 Frame 概念与假设
- [架构](docs/ARCHITECTURE.md)——代码地图、数据流、来源写回与回执
- [质量门](docs/QUALITY-GATES.md)——变更验证方式（全新上下文评审、正对照、真实使用视角）
- [用户指南](docs/USER-GUIDE.md)——安装、模型设置、来源、Frame 与故障排查
- [macOS 开发者预览](docs/MAC-PREVIEW.md)——CLI + 本地 Web 预览，另有未发布的 Electron alpha 打包/冒烟，已在 macOS arm64 CI 测试
- [Frame 示例](attention/examples/work.example.md)——注意力模板
- [注意力回路](docs/DECISION-LOOP.zh-CN.md)——Source → Hozo → 用户/Hozo → Source、各来源回传矩阵与当前缺口
- [Source Bridge / MCP](integrations/hozo-source-bridge/README.md)——本地请求与显式选择回传通道预览
- [Magpie Agent 插件](https://github.com/JankinLee/magpie-agent-hozo)——通过 Magpie 的可选 Judge/Prepare 模型配置

## 快速开始（Windows）

环境要求：Windows 10/11、推荐 Node.js 22 LTS、pnpm 12。

```bash
pnpm install
pnpm app
```

首次运行：

1. 保存你的 Frame（目标、完成判据、边界）。
2. 打开 **Settings → Model**，配置 **Judge** 与 **Prepare**——两者都需要真实模型和 API Key。mock 或缺失阶段不计入就绪（0/2 → 2/2）。“已就绪”只表示已通过配置门槛，不代表网络连通；请使用模型测试检查可达性。
3. 在 Sources 中连接来源。DSH 与 Claude Code CLI 需要本地 hook/插件设置，详见应用内面板或[用户指南](docs/USER-GUIDE.md)。

如需本地模型密钥，把 `.env.example` 复制为 `.env` 并填写内容（切勿提交 `.env`）。`~/.hozo`（打包应用）与 `attention/`（源码运行）保存私有本地数据，并已被 Git 忽略。

常用命令：

```bash
pnpm exec tsc --noEmit -p tsconfig.json
pnpm attention version
pnpm attention digest
pnpm attention inbox
pnpm attention trace --id <request-id>
pnpm package:portable
```

完整的顺序测试命令见 [CONTRIBUTING.md](CONTRIBUTING.md)。测试套件会逐文件运行，并使用固定测试时钟，避免定时复盘 sentinel 让结果依赖具体日期。

## 一分钟了解架构

```text
来源 / hooks / adapters
        │  规范化后的 AttentionRequest
        ▼
接收 → 判断/准备 → 策略 + 自主性 + 记忆 → 分配
        │                                      │
        ▼                                      ▼
   账本（只追加）                       展示面（Today / Outside）
        │                                      │
        └─ 观测/追踪 ←──────── UI / API / CLI
        │
        └─ 审批 / 问题 / 回复 + 明确决策回传 → 来源回执或如实未确认
```

实现按 `src/attention/` 下的 `core`（纯规则/类型）、`application`（判断、分配、记忆/自主、运行时）、`adapters`（来源、回复、模型）、`infrastructure`（账本、span、路径）和 `transport`（daemon、hook、UI）分层，并由测试强制导入边界。

确定性规则只处理机制、幂等性、预算和安全门。语义分类由 LLM Judge 完成；Judge/Prepare 未配置（或 Frame 仍是占位）时，Hozo 不会假装已就绪，也不会把源事件变成注意力请求——它们先作为未处理记录暂存，就绪后由 A_hozo 评估并自动推进（旧版暂存追加 revision/transition 收编；失败转为 needs-repair 异常记录）。模块与失败语义详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 已知限制 / 真实状态

- **以 Windows x64 为主**；macOS arm64 的 CLI + 本地 Web 开发者预览已在 GitHub Actions `macos-15` CI 上构建并测试（全量顺序测试、真实 Chrome DOM 测试、首跑 smoke，以及 ad-hoc 签名的 Electron alpha 包与打包后应用冒烟）；Linux 的打包与测试流程尚未验证。
- **人工验证范围**：Windows 打包与干净 profile 检查目前只在一台 Windows 机器上人工完成；macOS CI 运行在 GitHub-hosted runner 上，但干净真实 Mac 上的人工首跑、交互式 Electron GUI/CUA、跨机器人工安装与外部用户验收仍未验证。Mac Electron alpha 尚未 Developer ID 签名/公证，也未公开发布。
- **尚未达到生产级加固**：使用 localhost UI/hooks 和本地 bearer token，不支持多用户或网络暴露。不要把 Hozo 的端口暴露到不可信网络。
- **来源范围**：DSH 和 Claude Code CLI 具备真实回复路径；AgentOS 因没有公开的决策写回 API 而保持只读；Codex 具备 transcript 观察、只附着的共享 app-server 命令/文件变更审批写回、结构化提问回答与 transcript 回合结束卡回复（部分支持；`succeeded` 只表示关联的新回合已结束；独立回执仍未支持；提问答案采用与回复采用都未确认）；飞书接入目前仍是规范化器/测试夹具，尚未接入实时链路。
- **注意力回传取决于来源通道（主线预览）：** Claude Code、DSH 与 Codex 回传原生审批/提问/回复，并保留各自已记录的回执与限制；可回传的通用 JSONL 来源使用 Source Bridge 的本地回复文件（`submitted`、发起方未确认、无 agent ack），并可在来源未给选项时显示 Hozo 生成的 A_hozo M10 路径。原生来源尚未普遍接住 Hozo 生成的 M10 选择；被动来源（AgentOS/只读 Feed）没有回传通道；「无需用户注意力」的显式结果尚未回传给等待的 Agent。详见 [注意力回路](docs/DECISION-LOOP.zh-CN.md)。
- **Source Bridge 与 Magpie 插件分发：** Source Bridge 0.2.0 与 Magpie Agent 插件尚未发布 npm；插件经 GitHub 仓库安装，Magpie 插件页/市场发现尚未验收。Source Bridge 的 MCP Server 只有协议级测试，尚未做第三方 MCP 宿主验收。
- **尚无统一适配器市场**：DSH、Claude 与 Codex 仍使用独立传输。只读能力矩阵 manifest（`src/attention/core/source-capabilities.ts`，通过 `/api/status.sourceCapabilities`、`pnpm attention sources capabilities [--json]` 与 Settings → Sources 发布或展示）声明每个来源的观察/审批/提问/回复/回执支持度、接入条件（包括 DSH 能力级 opt-in、Codex observe 的 transcript 路径存在、Codex approval/question 需要运行中的共享 app-server 控制 socket 与 Hozo 的实时附着、Claude CLI 存在且版本 ≥ 2.1.259）、证据级别与宿主限制。Codex 审批为 `partial`：只附着、多客户端先答者胜、`serverRequest/resolved` 非成功；Codex 提问为 `partial`：静态证据类型 `request-resolved`（无 `item/completed`，resolved 只清 pending、不证明答案被采用）、需声明 `experimentalApi`、Plan 或 Default+feature 模式前提（Hozo 无法确认也绝不修改 Codex 配置/模式）、`isSecret` fail-closed 不认领、单答与 `isOther` 自定义门控、无采用/交付证明。Codex 回复同样为 `partial`，要求来源启用 + 控制 socket + Hozo 实时附着，静态证据类型 `turn-outcome`（与 turn/start 返回的 threadId+turnId 匹配的真实 `turn/completed`：只证明「回合结束」，不证明交付、验证或模型采纳）；限制包括只对 transcript 回合结束卡、只对既有线程（不 `thread/start`）、仅显式用户动作、空闲检查非原子（0.179.0 会把活动回合的 `turn/start` 输入并入当前回合；Hozo 发送前拒绝且不 steer/不排队）、不自动重试（仅发前失败可用同一 replyId+正文显式重试）、正文不可变、任何不确定都记未确认、回合结束不等于交付；回执仍为不支持。矩阵只在 daemon 报告已附着时把审批/提问/回复标为可用；它只用于呈现，统一写回协议/适配器市场仍属于后续工作。
- **结构**：`src/attention` 已按 core、application、adapters、infrastructure、transport 分层，并由测试强制导入边界；外层的 `src/model`、`src/memory/search`、`src/trace`、`src/usage` 与 agent loop 会被复用，而不是重新实现全部能力。
- **回执**：`accepted` 不等于成功。DSH 的成功要等后续回合结束；Claude 的成功要与经过验证的 stream-json result 行绑定。Claude AskUserQuestion 的回答先记为 `submitted`；只有同一进程内、5 分钟证据窗口内收到匹配的 PostToolUse 才升级为 `succeeded` + `tool_executed` 回执（TTL 过期、daemon 重启、匹配失败或缺失证据都不会升级），且该回执只证明来源工具带这些答案执行，不代表模型采纳答案或任务完成。超时/未知状态会显示为未确认，并且不会自动重试。Claude AskUserQuestion 在交互 TUI 可用；非交互 `-p` 需要 permission host（如 `--permission-prompt-tool`，`--permission-prompts none` 会移除），subagent 不可用，Hozo 不改变 Claude 启动参数。Codex 审批在 accept/decline 写入连接后先记 `submitted`，只由匹配的 `item/completed` 状态结算（`codex-approved-item-completed` 表示来源执行了已批准的项，不代表任务交付；`codex-declined-item-declined` 表示来源拒绝了该操作）；相反/失败状态、回合结束而无该项结果、连接断开与明确 TTL 都记为失败/超时或未确认，绝不写成功；`serverRequest/resolved` 只表示来源清除了 pending 请求。上一进程遗留的 `submitted` Codex 审批会在重启时（以及通用 sweep 兜底）终态化为 `timeout` + `codex-outcome-unconfirmed`，关闭卡片并解除归档阻塞，绝不升级为成功。Codex 结构化提问同样诚实：回答写入成功后只记 `submitted`（verb `answer`、by `user`、无答案文本的 `choice`、无回执）；`serverRequest/resolved`（或回合结束、连接断开、明确 TTL、daemon 重启）将其终态化为 `timeout` + `codex-answer-unconfirmed`（未写回时则 `returned_to_source`：`codex-question-cleared` / `codex-answer-not-submitted` / `codex-connection-lost`）。答案文本绝不进入 ledger/summary/evidence/日志/错误；真实 host 可能在下一轮模型输入中消费答案，但 Hozo 观察不到也绝不声称模型已采用。Codex 回复同样诚实：`succeeded` 只表示关联的新回合以 `turn/completed` 状态 `completed` 结束（UI 文案明确「回合结束；不代表工作已交付验证」）；`failed`/`interrupted` 回合记为 `failed`；`unconfirmed` 记录（超时、断连、重启、发送中停用来源、未知状态、输入被并入其他回合）是终态，永不自动重试。回复正文是用户主动输入，按 DSH/Claude 回复同样存入回复记录；审批/提问答案 payload 绝不混入。
- **无遥测 / 无云同步**：除非你明确发送来源回复，本地数据都只保存在磁盘上。
- **本地安装包未签名**：默认没有代码签名证书，因此 Windows 可能显示 SmartScreen 提示。在正式发布渠道分发前，请先签署发布产物。
- 部分历史设计文档有意归档在公开快照之外；旧草稿中的链接可能指向这里不存在的私有笔记。

## 贡献与安全

- [CONTRIBUTING.md](CONTRIBUTING.md)——环境配置、测试命令、范围规则与适合上手的领域。
- [Issue 表单](https://github.com/JankinLee/hozo/issues/new/choose)——问题报告、功能请求、macOS 首跑反馈与来源适配器提案，中英文均可；切勿包含密钥、个人路径或私人账本内容。
- [SECURITY.md](SECURITY.md)——本地安全模型与私密漏洞报告方式。
- [CHANGELOG.md](CHANGELOG.md)——公开预览版变更。
- 许可证：[Apache-2.0](LICENSE) · 版权归 2026 Hozo contributors 所有 · 详见 [NOTICE](NOTICE)。

欢迎提交 Pull Request。新增来源写回行为或大型重构前，请先创建一个范围明确的小 Issue；切勿包含密钥、个人路径、账本数据或会话记录。
