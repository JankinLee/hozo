# legacy/ — 不契合 Hozo 定位的历史实现归档

此目录只存放**不再属于 Hozo 现行定位**的历史实现；它不是默认运行入口，也不是可 imports 的公共模块（仅 `legacy/harness/index.ts` 作为显式冻结的旧 REPL gate 由 `pnpm start:legacy` 调用）。

## 规则

- 迁入前先确认没有现行 src / scripts / tests 的运行 import；如果还有消费者，先解耦。
- 每一批迁移在这里写清：原路径 → 当前路径、为什么不再契合 Hozo、替代者/状态、原引用说明。
- 迁入后不得被 src/attention 或默认入口 import；import-boundary 测试把 legacy/ 视为冻结区域。
- 不删旧代码（可审阅、可追责）；本文件只记录迁移，不要在这里写状态流水账。

## 已迁入

### 2026-12-16 · 旧 REPL harness 入口（E5 第一批）

| 原路径 | 当前路径 | 为什么不再契合 Hozo | 替代者 / 状态 |
|---|---|---|---|
| `src/index.ts` | `legacy/harness/index.ts` | 旧 REPL 的 opt-in gate；`init` 分支不属于 legacy，已拆到 `src/init.ts` | 默认入口为 `src/attention/cli.ts`；旧入口仅在 `HOZO_LEGACY_REPL=1` / `--legacy` 下可用，默认 exit 1 |
| `src/main.ts` | `legacy/harness/main.ts` | 旧通用助手 harness 的启动组装 | 现行产品为 `pnpm start` / `pnpm app`；仅显式冻结保留 |
| `src/repl.ts` | `legacy/harness/repl.ts` | 通用对话 REPL（RAG / skills / plugins / Feishu / cron / sub-agent），不属于注意力管理产品 | 无替代品；不接线 |
| `src/bootstrap.ts` | `legacy/harness/bootstrap.ts` | 旧 runtime 组装 | 现行入口在 `src/attention/` |
| `src/bootstrap.smoke.ts` | `legacy/harness/bootstrap.smoke.ts` | 旧 bootstrap smoke | `pnpm smoke:bootstrap` 仍指向新路径 |

- 原引用：`src/index.ts` 动态 import `main.ts` / `repl.ts`；`package.json` 的 `start:legacy` / `continue` / `init` / `smoke:bootstrap`；`src/attention/import-boundary.spec.ts` 的入口测试。现已改为：gate 与旧入口在 `legacy/harness/`，init 在 `src/init.ts`，入口测试读/执行 `legacy/harness/index.ts`；`src/attention` 与默认入口不 import legacy。
- `src/config/init.ts` 保留：`pnpm init` → `tsx src/init.ts` → `runInit()`。
- 外层 `src/agent`、`src/tools`、`src/context`、`src/memory`、`src/rag`、`src/skills`、`src/session`、`src/trace`、`src/usage`、`src/config`、`src/security` 按 ATTENTION-MIGRATION §3 是保留底座（部分待改造）；`src/channels` / `src/cron` 保留（Sink / 定时）；`src/agents` / `src/plugins` 冻结；`src/commands` 待改造。它们不是 legacy；当前未接 attention 默认路径只表示待整合。
