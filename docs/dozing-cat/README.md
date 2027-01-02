# Dozing-cat Solution/Constraint Library（只读本地索引）

Hozo 侧对 Dozing-cat 存量方案/约束的只读派生：把 7 个既有 wiki 页转成统一的 Solution/Constraint Card，并随源码打包为离线索引。Dozing-cat 原页仍是事实来源宿主；这里不写 wiki、不把通用方案当作用户记忆或生效规则。

## 当前状态

- **已有**：7 张卡（5 solution / 2 constraint）、字段校验、离线检索函数、只读 CLI；Dozing-cat 不在线也可用；model Prepare 会按请求最多选取 1 张相关卡作为只读引用加入 ContextPack 的 `cards` 区（800 字预算；Judge 不读取；`PreparedAction.references` 记录所给卡 id；有单测）；Friction Card 可生成 Hozo 本地的脱敏待审反馈 outbox（pending，不写 Dozing-cat）；已有 1 条 outbox 记录标记为 accepted（reviewedBy: `A_attn (owner directive)`），来源页 `wiki/patterns/automation-pipeline.md` 与 Hozo 派生卡 `dc-automation-pipeline` 曾在 accepted 后人工更新（历史；当前来源页已变更，见下）；Hozo 当前没有自动接受或自动写回路径。卡片复审提供只读队列函数与 `pnpm attention dozing-cat due [--days N] [--json]`（当前 7 卡 `reviewAt` 均为 2027-01-13；只列 due/upcoming/invalid，不自动修改卡片）。
- **卡级使用统计（只读）**：`pnpm attention dozing-cat usage [--json]` 从 ledger 的 `prepared.references` 连接到请求后续结果，按卡汇总 `references`（提供过的 prepared 事件数）、`requests`（不同请求 id）、`outcomeRequests`（合并请求归到一个 allocation anchor，避免重复计结果），以及终态、归档覆盖、acted、最新 disposition、resolution 与 receipt。结果同时给出逐卡的 0 起始桶与逐 (卡, 请求) 行；未出现的已知卡仍显示 0，未知卡 id 标为 `cardKnown=false`。**引用只表示该只读卡被提供给 Prepare，不证明模型采纳、卡片生效或产生因果/价值**；不写 ledger、Frame、memory、Dozing-cat。2027-01-02 对 live ledger 的只读聚合（显式 `HOZO_LEDGER`，数据目录隔离）：11 条引用行——`dc-decision-first` 10、`dc-hook-observability` 1；2 条归档、0 条 acted；ledger SHA-256 前后一致。此前 2027-01-01 的 8 条记录保留为历史观察，不再作为当前计数。
- **后台到期提醒（sentinel）**：daemon tick 在 Frame 与 Judge/Prepare 就绪时运行 `dueSentinels`；当复审队列存在 `due` 卡且距上一次同一提醒超过 7 天时，生成 `sentinel:dozing-cat-review:<UTC 日期>` 候选（`source=sentinel`、`class=decide`、`priority=1`、`kind=decision`、`bucket=investment`，summary 含到期卡数与最早 `reviewAt`），交给正常 Judge-first/ingest 流程。它不绕过 Frame、预算、窗口或分配；Judge 判 `notManaged` 时仅留 judge 审计用于节流；接收或审计后的 7 天内不重复。它不自动复审、不自动更新 `reviewAt`/索引/来源页，也不写 Dozing-cat。当前 7 张卡 `reviewAt` 均为 2027-01-13，live 在到期前不会触发；测试覆盖到期触发、接收/`notManaged` 审计节流与 7 天后重复。仍可手动运行 `pnpm attention dozing-cat due [--days N]`。
- **尚未**：更多真实请求/自动化候选中的使用与验证记录（live Hozo 正在运行，模型已切真实 deepseek-flash，readiness=true、真实 judge 调用 origin=llm；卡级引用/归档/生命周期统计不等于采纳或价值）；Dozing-cat 待审 Feed/Inbox 的非 Agent 申请示例；更多经验回流与方案复审。这些属于 g1/g2/g3 的后续验收，不因索引与 Prepare 接入存在而宣称完成。
- **Feed/Inbox 预览（只读文件源）**：`pnpm attention dozing-cat feed --file <Inbox/FEED.md> [--json]` 解析 FEED 表，只把 `pending` 行转成非 Agent AttentionRequest 候选并报告来源适配缺口。真实 `Inbox/FEED.md`（2026-12-30）为 8 行、0 pending；没有实时入口、没有自动 ingest、没有决定回传 Dozing-cat，未声明 g1④ 完成。
- **反馈待审 outbox（Hozo 本地）**：`pnpm attention dozing-cat outbox --from-friction <frictionCardId> [--json]` 从 Friction Card 生成脱敏 pending 候选到 `<attention>/workspace/outbox/dozing-cat/`，`outbox --list [--json]` 查看。条目只含聚合频率/时间、定性字段和关联卡 id，不含原始 evidence/request id/summary/cwd；不写 Dozing-cat、不自动接受，人工审核状态不会被同步覆盖。已有 1 条记录（`dozing-cat-outbox:friction:fallback:attn_unready`）状态为 accepted，review 记录为 reviewedBy `A_attn (owner directive)`；来源页与派生卡随后人工更新（历史；当前来源页已变更，见下）。Hozo 不自动接受，也不自动写 Dozing-cat。outbox schema 校验人工审核一致性：status 与 review.status 必须同为 pending/accepted/rejected；pending 的 reviewer/at/decision 必须为空，accepted/rejected 必须有非空 reviewedBy、有效 reviewedAt 与匹配的 decision；不一致文件加载时 fail-closed，不被自动覆盖。
- 提取日期：2026-12-30；索引内记录每页的 path、maturity、sourceCreated/sourceUpdated、sourceStatus 与抽取时的 sha256。

## 卡片

| 卡片 id | 类型 | 来源页（Dozing-cat） | 成熟度/状态 | Hozo 用途 |
|---|---|---|---|---|
| `dc-automation-pipeline` | solution | `wiki/patterns/automation-pipeline.md` | Seed | 自动化候选的四部件与降级/告警/幂等检查 |
| `dc-workflow-sedimentation` | solution | `wiki/patterns/workflow-sedimentation.md` | Seed | 判断何时值得固化/自动化，避免先搭系统 |
| `dc-decision-first` | constraint | `wiki/patterns/decision-first.md` | Seed | policy/自动化/Frame 语义变更必须 owner 确认 |
| `dc-friction-as-signal` | solution | `wiki/concepts/friction-as-signal.md` | Tree | Friction Card / 摩擦嗅探的结构性判断 |
| `dc-agent-permission-system` | constraint | `wiki/concepts/agent-permission-system.md` | N/A · needs-review | 来源权限不回退、来源动作以回执为准 |
| `dc-hook-observability` | solution | `wiki/concepts/hook-observability.md` | Seed · needs-review | 验证必然执行、失败发声、可观测性 |
| `dc-agent-deployment` | solution | `wiki/concepts/agent-deployment.md` | Seed · needs-review | 本地优先、持久状态、幂等与崩溃恢复 |

每张卡包含：适用/不适用、trigger/executor/verifier/notifier、约束、失败模式、降级/告警/幂等、证据/成熟度与 caveats、Hozo 用途与边界、复审日期。四部件与三件套是为 Hozo 复用做的规范化，不是来源页逐字转录。`review.status=indexed` 只表示已收录进本地只读索引，不表示已验证或批准；来源页标注 needs-review 的，卡片保留该状态并在证据里写明需要按版本/原始来源复核。

`dc-agent-permission-system` 的 Hozo 派生卡做了一次范围修订（narrow）：只采用来源权限不回退与“权限/判断分离”约束；不采用来源页提到的 LLM 分类器自动审批作为 Hozo 的授权路径。这是本索引的范围处置，不是对 Dozing-cat wiki 的修改。

`dc-agent-deployment` 的 Hozo 派生卡在 2026-12-30 被识别为**长期未被真实使用**（没有真实 Hozo 自动化/候选引用它）且来源页为 Seed · needs-review，做了一次范围修订（narrow）：只保留持久状态、幂等、超时/成本上限与本地优先检查；不采用云部署/E2B/共享内核等具体部署建议，也不据此引入新服务或基础设施。它仍在索引中可读，待真实无人值守自动化需求出现后再修订/启用；这是 Hozo 派生卡的范围处置，不是对 Dozing-cat wiki 的修改。

**真实使用记录（2026-12-30）**：真实 friction 候选 `friction:fallback:attn_unready`（42 次最终未就绪回退）生成了自动化候选（`fallback-watch` / `restore-readiness`），引用了 `dc-automation-pipeline`（四部件与降级/告警/幂等）、`dc-hook-observability`（失败发声/可观测）、`dc-friction-as-signal`（结构性摩擦）与 `dc-decision-first`（模型配置/成本归 owner，本次 owner 指示自主执行）。`fallback-watch` 已实现并接入 daemon；受控隔离 daemon 实测观察到 readiness not-ready warning（临时 attention 目录、repo config，judge mock；feed 只读 0 候选、无 ledger 创建）。`restore-readiness` 已改为真实 deepseek-flash（`attention.judge`/`prepare` 使用有效 env key；旧 DPAPI key 401 失效已替换），readiness=true，真实 judge 调用返回 `origin: "llm"`；release portable bundle 与 zip 已重打包并验证，用户 live Hozo 已重启运行新 bundle（app-main.log 2026-12-30T11:29:11Z version 1.1.0 / daemon entry bundle；加载 `~/.hozo/hozo.config.json`；当前 ready 因此无 not-ready 转换日志）；bundle/zip 在派生卡更新后再次重打包（新 sha `1a9f6b12…ace9` 已入 bundle、旧 sha 不在；zip 哈希与磁盘一致）。**Dozing-cat 回流**：outbox 条目被标记为 accepted（reviewedBy: `A_attn (owner directive)`），来源页与派生卡随后人工更新：`wiki/patterns/automation-pipeline.md`（新增“就绪守卫”经验：配置存在≠依赖可用、受控真实调用探针、401/额度/网络失败按失败）以及 Hozo 派生卡 `dc-automation-pipeline` 的 sha256/summary/constraints/hozoUse。使用方式是只读引用与候选字段/验证约束，不把 Seed 卡当运行规则，不自动写 wiki；Hozo 侧实现/测试见 `readiness-watch.ts` 与对应 spec。**当前来源状态（2027-01-01 只读核对）**：来源页 `automation-pipeline.md` 的当前 SHA-256 为 `fae22f7a…`，与索引卡及 live outbox resolution 记录的 `1a9f6b12…` 不一致；其余 6 张卡仍与各自来源页一致。上述 accepted/人工回流是历史记录，`dc-automation-pipeline` 派生卡当前陈旧，需人工复核来源变更后重新提取/更新；Hozo 不自动覆盖来源页或派生卡。

## 位置与校验

- 索引：[`index.json`](../../src/attention/application/dozing-cat/index.json)（schemaVersion 1，`readOnly: true`）。
- 读取/校验：[`dozing-cat-library.ts`](../../src/attention/application/dozing-cat-library.ts)，JSON 随模块打包，不发起网络请求。
- 测试：[`dozing-cat-library.spec.ts`](../../src/attention/application/dozing-cat-library.spec.ts) 与 [`cli.e2e.spec.ts`](../../src/attention/integration/cli.e2e.spec.ts)。
- 校验失败即拒绝加载：至少 6 张卡、id 唯一、类型只能是 solution/constraint、四部件与三件套非空、来源 sha256 格式、必需字段齐全。

## 只读检索（CLI）

```bash
pnpm attention dozing-cat list
pnpm attention dozing-cat list --kind constraint
pnpm attention dozing-cat search 摩擦
pnpm attention dozing-cat show dc-friction-as-signal
pnpm attention dozing-cat due [--days N] [--json]
pnpm attention dozing-cat usage [--json]
```

输出仅来自本地索引与（`usage` 时的）本地 ledger；不读写 Dozing-cat 仓库、不写 wiki、不写 ledger、Frame 或 memory。`show` 打印来源、成熟度/状态、四部件、约束、失败模式、降级/告警/幂等、证据 caveats、Hozo 用途/边界与复审日期。`usage` 是只读关联证据（引用 → 后续状态），不是因果、模型采纳或价值证明。

## 边界

- 卡片是通用方案/约束，不是 Hozo 用户记忆；不能用它推断“这个人重视什么”。
- 卡片不是生效 policy/Frame/自动化规则；不得自动升格，语义变更仍需 owner 确认。
- Hozo 不自动写 Dozing-cat；回流先进入脱敏、带出处、待审核的 outbox，显式接受后才手动更新源页/派生卡（2026-12-30 已有一条按 owner 自主指令接受并更新 automation-pipeline.md）。
- 卡片中的权限/来源边界优先于自动化收益：来源授权、执行与回执仍归来源，Hozo 只控制人的注意力与自身有界动作。
- 来源页有 `needs-review` 时保持该状态；工具细节与版本相关的说法需按版本复核，不当作当前事实承诺。

## 更新方式

1. 人工确认要收录/修订的 Dozing-cat 页与原始来源；用来源页 sha256 对比索引中记录的 hash，判断是否有变化。
2. 只重新派生受影响卡片；保留成熟度、needs-review、caveats 与来源出处；不要复制整页 wiki。
3. 经人工审核后更新索引的 `extractedAt` 与 hash，运行 `pnpm exec tsc --noEmit -p tsconfig.json`、本库单测与 CLI e2e；全量顺序回归仅在重大 goal 交付前或重大改动时运行，不在每个小切片/审查修复后反复跑。
4. 自动读取 Dozing-cat 或自动写回 wiki 不在本阶段范围；后续回流只进入待审 outbox。

## 相关

- [下一阶段计划](../plans/archive/HOZO-NEXT-STAGE.md)（g3 Dozing-cat 激活）
- [质量门](../QUALITY-GATES.md)
