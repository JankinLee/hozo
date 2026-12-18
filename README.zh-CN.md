[English](README.md) | 简体中文

# Hozo（惑作）

> **Hozo 是一个本地优先的注意力管理器。** 外部世界负责申请注意力请求，Hozo 负责在注意力预算下最大化人类注意力的价值：决定哪些内容值得占用你的注意力、何时呈现，以及以什么形式呈现。

Hozo 位于“请求你注意的人、智能体与工具”和“你有限的注意力”之间。来源提交注意力请求后，Hozo 会读取你的 **Frame（帧）**——目标、边界、时间窗口与预算——借助 LLM Judge 和准备好的上下文进行判断，并记录请求应当被接受、延后、打回还是吸收。重要决定会带有上下文与证据，而不是一条未经处理的原始通知。

当前是早期**公开预览版**（优先支持 Windows 桌面端）。它尚未达到生产级加固，也不是通用智能体框架或模型路由器。

## 当前快照包含

- **Frame → 判断 → 准备 → 分配**：由用户定义边界和注意力窗口；使用 LLM Judge/Prepare；生成六行决策理由与可读的结论。
- **本地可检查账本**：每个请求、判断、分配、区别/准备好的上下文、用户操作与回执都会追加到本地 JSONL 账本。无遥测、无云同步。
- **来源集成**
  - **DSH**：接收会话事件以及真实的审批/问题，并通过按需启用的宿主插件提供**真实回复**（DSH `sessionController.prompt`、幂等请求 ID、与回合结束绑定的回执）。
  - **Claude Code CLI**：接入 hooks/transcripts，并通过带保护的无头 `claude.exe --resume` 会话提供**真实回复**；使用显式权限参数并验证结果。
  - 通用 JSON/JSONL 来源；只读 Codex transcript 适配器；AgentOS 只读决策交接（不伪造写回 API）。
- **有边界的自主性**：0–3 级；只有 Judge 和 Prepare 都配置了可用真实模型时才默认使用 3 级。`actionGrants` 初始为空，因此来源操作仍需按能力显式授权。模型缺失、mock 或无效时，A_attn 会被禁用，请求会直接呈现给你，而不会套用确定性规则。
- **校准与学习**：pull-now / ignore / defer / edit / undo 操作会反馈到本地记忆；提供按能力划分的暂缓、提案与复核；不会把记忆作为事实偷偷注入提示词。
- **可观测性与引导**：Today / Outside / Observability / Settings；模型就绪引导（0/2 → 2/2）、Judge/Prepare span、路由原因、成本/延迟/历史。
- **Windows x64 打包**：便携版与 NSIS 安装包；卸载时默认保留本地历史，并提供显式删除数据的选项。

“可用功能与限制”见下方 **已知限制**。以下设计文档面向贡献者：

- [理念对齐](docs/ALIGNMENT.md)——一页纸速读核心与常见误读
- [注意力宪章](docs/ATTENTION-CHARTER.md)——产品边界、价值模型、分配与六行桥接
- [记录模型](docs/RECORD-MODEL.md)——Distinction / Decision / Log
- [帧与差异](docs/FRAME-AND-DIFF.md)——运行时 Frame 概念与假设
- [架构](docs/ARCHITECTURE.md)——代码地图、数据流、来源写回与回执
- [质量门](docs/QUALITY-GATES.md)——变更验证方式（全新上下文评审、正对照、真实使用视角）
- [用户指南](docs/USER-GUIDE.md)——安装、模型设置、来源、Frame 与故障排查
- [Frame 示例](attention/examples/work.example.md)——注意力模板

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
        └─ 审批 / 问题 / 回复 → 来源回执
```

确定性规则只处理机制、幂等性、预算和安全门。语义分类由 LLM Judge 完成；Judge/Prepare 未配置时，Hozo 不会假装具备 A_attn 能力，而是把请求直接交给人类。模块与失败语义详见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 已知限制 / 真实状态

- **以 Windows x64 为主**；macOS/Linux 的打包与测试流程尚未验证。
- **尚未达到生产级加固**：使用 localhost UI/hooks 和本地 bearer token，不支持多用户或网络暴露。不要把 Hozo 的端口暴露到不可信网络。
- **来源范围**：DSH 和 Claude Code CLI 具备真实回复路径；AgentOS 因没有公开的决策写回 API 而保持只读；Codex 为只读；飞书接入目前仍是规范化器/测试夹具，尚未接入实时链路。
- **尚无统一适配器市场**：DSH 与 Claude 使用独立传输；统一 manifest/能力协议属于后续工作。
- **结构债务**：`src/attention` 仍包含许多位于同一目录的应用/传输模块；按职责拆分（core / application / adapters / transport）已列入计划。外层的 `src/model`、`src/memory/search`、`src/trace`、`src/usage` 与 agent loop 会被复用，而不是重新实现全部能力。
- **回执**：`accepted` 不等于成功。DSH 的成功要等后续回合结束；Claude 的成功要与经过验证的 stream-json result 行绑定。超时/未知状态会显示为未确认，并且不会自动重试。
- **无遥测 / 无云同步**：除非你明确发送来源回复，本地数据都只保存在磁盘上。
- **本地安装包未签名**：默认没有代码签名证书，因此 Windows 可能显示 SmartScreen 提示。在正式发布渠道分发前，请先签署发布产物。
- 部分历史设计文档有意归档在公开快照之外；旧草稿中的链接可能指向这里不存在的私有笔记。

## 贡献与安全

- [CONTRIBUTING.md](CONTRIBUTING.md)——环境配置、测试命令、范围规则与适合上手的领域。
- [SECURITY.md](SECURITY.md)——本地安全模型与私密漏洞报告方式。
- [CHANGELOG.md](CHANGELOG.md)——公开预览版变更。
- 许可证：[Apache-2.0](LICENSE) · 版权归 2026 Hozo contributors 所有 · 详见 [NOTICE](NOTICE)。

欢迎提交 Pull Request。新增来源写回行为或大型重构前，请先创建一个范围明确的小 Issue；切勿包含密钥、个人路径、账本数据或会话记录。
