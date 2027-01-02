# Hozo 用户指南

> 本指南取代 README 里的用户操作细节；README 保留开发与文档入口。理念速读见 [ALIGNMENT.md](ALIGNMENT.md)，完整产品模型见 [ATTENTION-CHARTER.md](ATTENTION-CHARTER.md)。
>
> 适用于 **1.1.0 便携版（Windows x64）**。  
> Hozo 是注意力管理产品：外部世界负责申请注意力请求，Hozo 负责在注意力预算下最大化人类注意力的价值。
> 数据本地，无遥测。

## 0. 10 分钟上手

1. 解压 `Hozo-1.1.0-portable-win-x64.zip`。
2. 双击 `Hozo.exe`。若从带有 `ELECTRON_RUN_AS_NODE` 的终端启动，用 `Hozo.cmd`。
3. 首屏确认 Frame：可直接点 **使用通用 Frame（推荐）** 保存一个完整可用的默认政策，也可填写目标、完成判据、永不打扰类别后保存；保存后完整界面才展开。
4. **Settings → Model** 配置 **Judge** 和 **Prepare** 两个阶段（缺一不可）：默认已预填 deepseek → deepseek-flash，粘贴 API Key → **保存判断** → **保存预备**，到 2/2 就绪。只配一个阶段、使用 mock、或缺少 API Key 都算未就绪——**未就绪时 Hozo 不认领阻塞请求，也不产生注意力；非阻塞源事件只暂存，不会作为注意力请求打扰你**。也可以只在 `%USERPROFILE%\.hozo\.env` 写 `DEEPSEEK_API_KEY=...`（或全局 `model` 配置）；Model 页会显示继承的生效值，留空 key 保持不变。
5. Sources 面板点 **Enable** 接入 Claude / Codex；AgentOS 用 **Add source**。
6. 等下一次 daemon tick（默认 30 秒）；Delivery Brief 出现请求后 按 source 动作按钮处理，或 Defer / Trace。

> Today 的 Delivery Brief 顶部常驻一条 readiness strip：未就绪时显示 **已就绪 0 / 2**、每阶段状态和 **配置模型 →**，并显示暂存计数（已评估 / 待评估 / 旧版暂存）与暂存归档入口；就绪后暂存项由 daemon 在下一次 tick 起自动评估并推进到正常生命周期（旧版暂存通过追加新 revision + `held_transition` 收编，旧事件不改写）；通常不再显示普通暂存，只在没有可用来源时提示 **接入来源 →**。但若模型已就绪且仍有已评估、尚未自动释放的暂存（例如仅打开 UI 而没有 daemon tick），strip 会显示这些暂存和操作。评估时的 Frame 或生效策略与当前不一致时不会释放或自动重判，并显示原因：这种可恢复的阻塞可在切回原 Frame 后用「处理已评估暂存」手动释放，也可归档；缺少可验证的 Frame 引用或引用不一致的异常项无法绑定到任何原 Frame，只能归档。**「已就绪」只表示两个阶段都配置了真实模型 + API Key（配置门），不代表连通**——连通性用 Model 页的 **Test saved** 确认；mock 的 Test 会「通过」但会明确标记为演示模型、**不能启用 Hozo**。

## 1. 安装 / 卸载 / 更新

- **NSIS 安装器**：运行 `Hozo-1.1.0-setup.exe`；可选安装目录；静默 `/S`。安装器未签名，Windows 可能提示未知发布者。
- **便携**：解压即用；程序目录与数据目录分离。
- **安装脚本**：右键 `Install-Hozo.ps1` → 使用 PowerShell 运行；复制到 `%LOCALAPPDATA%\Hozo` 并创建桌面快捷方式。可自定义：`Install-Hozo.ps1 -Destination D:\Apps\Hozo -NoShortcut`。
- **卸载（是否删除历史数据）**：默认保留 `%USERPROFILE%\.hozo`（帧、历史 ledger、源设置与 `.env` 里的 API key）；只有明确勾选或传参才会删除，且不可恢复。
  - NSIS：交互卸载用**选项页 checkbox**「Also delete Hozo history data」选择；默认不勾选 = 保留，勾选 = 卸载时删除整个 `%USERPROFILE%\.hozo`（不使用阻塞弹窗）。静默 `/S` 不弹窗、保留数据，结果追加到 `%TEMP%\Hozo-uninstall.log`；确需静默删除时显式 `/S /DELETE_DATA`。
  - 便携：`Uninstall-Hozo.ps1` 不弹窗、不阻塞、不读标准输入；默认保留并打印数据目录（`-NoPrompt` 仅为兼容旧调用保留）。删除必须显式 `-DeleteData`。
  - 保留的数据可稍后手动删除 `%USERPROFILE%\.hozo`。
- **更新**：解压新 ZIP 覆盖程序目录；数据目录不动。
- **模型配置来源（跨更新保留）**：配置按 `HOZO_CONFIG`（显式指定即固定，文件缺失不会偷偷回退）> 用户目录 `%USERPROFILE%\.hozo\hozo.config.json`（或 `HOZO_HOME`）> 安装/exe 目录 `hozo.config.json` > 工作目录查找。`.env` 在设置 `HOZO_ENV_FILE` 时固定读取该文件；否则按用户目录 `.env` > 安装/exe 目录 `.env` > 工作目录加载。进程环境变量永远优先；文件里留空的 key（如模板里的 `DEEPSEEK_API_KEY=`）视为未设置，不会遮蔽较低优先级的真实值。安装目录的配置只作高级 fallback，覆盖更新会丢失；把密钥与配置放在 `%USERPROFILE%\.hozo`。首次启动会在用户目录创建一个空的 `.env` 模板（`DEEPSEEK_API_KEY=`，不覆盖已有文件，不写真实 key）。Model 页会显示生效的配置来源与已存在的 env 文件路径（只显示路径，不显示 key）。
- **后台**：关闭窗口 = 留在系统托盘，不退出；托盘菜单有 Open Hozo / Start at login / Quit。daemon 异常退出会自动重启（2s 起，指数退避）；HTTP 连续 3 次无响应（约 45s）也会强制重启。`app-main.log` 记录 `daemon exited` / `daemon force restart` / `daemon restarted`。
- Windows x64；没有自动更新。

## 2. 帧：你的注意力边界

首跑向导可一键点 **使用通用 Frame（推荐）**：它是一份完整可用政策（**目标**、**完成判据**、**永不打扰的类别（never）**、**排除范围（outOfScope）**，以及模板默认的窗口 / 预算 / quiet / allocation / priorityRules），不是占位符，保存后不需要先写完整 goal/doneWhen 才能运行 Hozo。也可以只填写这四项来自定义；通用预设只是默认来源，字段仍可继续修改。窗口 / 预算等在 **高级契约（JSON）** 里调整。表单里的 **Draft with Hozo / 让 Hozo 起草** 会基于当前 Frame + 最近请求样本生成草案并显示依据/问题；配置了模型时走模型，否则用样本 fallback。草案只预填，必须点 **保存帧** 才写帧。

帧文件在 `%USERPROFILE%\.hozo\attention\frames\<domain>.md`。YAML 块是唯一权威；文件头部的“实现状态”注明了哪些字段真的被消费、哪些只是声明。

- 一个文件一个域；默认 `domain: work`。
- 首跑后应用仍显示 **Frame** 面板，可直接改 goal / doneWhen / never / outOfScope；另有默认折叠的 **高级契约 (JSON)** 字段可改 windows / budget / priorityRules / quiet / allocation（reserve / borrow）（默认值由当前 Frame 带入，保存前校验）。Hozo Draft 的 LLM prompt 也包含这些字段。当 Frame 有多个 Goal 时，Frame 面板额外显示「全部目标 / All goals」只读列表；展开任一目标可查看完整文本与完成判据，上方 goal / doneWhen 表单仍只编辑第一个 Goal，保存不会修改或删除其他 Goal。另一些 YAML 扩展字段仍可直接编辑文件。
- **通用预设与 specific Frame**：`preset: general` 表示通用预设；没有该标记的既有 / 手写 Frame 是 specific，不会被自动改写。Frame 面板显示当前来源与已覆盖字段；通用 Frame 可点 **恢复通用预设** 将政策字段和高级默认值填回表单，**仍需点保存帧才生效**（autonomy 由 Autonomy 设置，不随预设重置）。`capabilityGrants` 是 Frame 的显式能力授权字段（例如 `m10.source_return`）：通用预设模板默认带该授权，旧 general Frame 没有该字段时仍按预设默认；`work` 等手写 Frame 默认不授权，在 YAML 中显式添加 grants 才开启（显式空列表 `[]` 表示撤销默认）。表单保存不会丢弃该字段，授权变化也进入 Frame 身份哈希。
- 删除文件会让应用重建一个 bootstrap 帧（会丢当前内容）。
- 帧必须 `status: active`、`todo: []`、`never` 与 `windows` 非空。
- 新首装帧默认 `autonomy.level: 3`（最高）并带默认 `policies`；`actionGrants` 默认空，所以 bounded_act 仍需逐项授权，也不会默认放开 bash 等任何工具。未声明 autonomy 的旧帧也按默认 3 生效。**待决的 DSH 审批 / Claude 权限卡**提供一次性入口「未来 24 小时自动放行此工具」：确认后写入 scope 精确到 capability + tool、24h 到期的 `allow_once` 逐项授权，并且只对当前真实待决、capability 与工具都匹配的请求生效；同一次确认也会立即把当前请求的「允许一次」提交给来源，但 resolution 仍先记 `submitted`，DSH 来源 ack（Claude 为 hook 响应成功写出）后才算 `succeeded` 并带回执，未确认前 UI 只显示“已提交”。此后经 Judge 接受且需要同类来源审批的请求由 runtime 自动「允许一次」并留来源回执（`by: a_attn` + authorization）。**Settings → Autonomy** 显示每个 grant 的 scope / 到期 / 策略并可逐项撤销；撤销或过期只阻止未来自动执行，已经发给来源（DSH / Claude 已确认）的允许无法撤回。接口为 `POST /api/autonomy/quick-grant`（`{capability, toolName, requestId}`；需本地 UI token）。可随时用 **Settings → Autonomy** 或 `/api/autonomy` 向任一方向直接调级（无逐级限制）；默认校准 hold 会按你的真实动作收紧相关能力。
- **首装 / 占位 Frame 门**：若帧仍是 bootstrap 占位（`bootstrap: true`，或 goal/doneWhen 仍含「待填」），它不是可用的语义契约，配置的 autonomy 不生效。Hozo 不运行（不调用 Judge/Prepare、不合并、不做窗口/优先级路由与自治动作）；已启用 source 的非阻塞事件只写入 `request_received` + `held`（reason `Hozo not ready: first-run frame not defined`），不产生 allocation / prepared / delivery / 注意力卡片。启动 repair、CLI `judge`/`prepare`/`disclose`/`rejudge` 在占位帧下也会拒绝或跳过；选择或填好 Frame 并保存后恢复；就绪后 held 项由 Hozo 评估并自动推进（旧版 held 通过追加 revision + `held_transition` 收编，旧事件不改写；评估/收编失败转为可见异常记录），暂存 strip 随之隐藏。
- **边界判定**：Judge 按语义识别 Frame 里的 `never` / `outOfScope` / `notManaged`（返回 `boundary` 与命中条目）。never 始终拒绝/不交付；outOfScope 走吸收/列出策略；notManaged 不进入活跃处理。`pnpm attention ingest --judge` 在写账本前识别 notManaged 时不产生请求记录；daemon 的非阻塞路径（Claude 普通 hook、source pull、sentinel）现在也先 Judge：Claude 普通 hook 先写入持久化 pending-judge 队列（hook 响应不等待 Judge，保留 receivedAt），source pull/sentinel 在 tick 预判，notManaged 不写任何 ledger 事件或 prepared。阻塞来源决策（DSH approval/question、Claude PermissionRequest）本来就等待 Judge，现在也先 Judge；notManaged 交回来源（handled:false / 不返回权限决策）且不产记录；Hozo 未就绪时这类请求同样不被认领，直接留在来源原生界面且不写账本。只有 DSH turn_end 突发合并仍先保留临时候选，迟到的 notManaged 会被覆盖为不可交付记录（保留审计，且不生成 prepared）。字面命中 never/outOfScope 仍作为安全兜底。
- **模型门：未同时配置可用的真实 Judge 与 Prepare LLM 时，不提供任何 Hozo 判断能力。** mock / 未配置 / 缺 key（任一阶段）都算未就绪：effective autonomy=0，`prepare_context`、`self_heal`、`low_risk_decide`、`bounded_act` 全部关闭（`reject_pseudo` 当前未实现，不启用）；不自动吸收/自愈/代决/代行，也不应用确定性窗口/优先级/needs-merge/escape 约束。非阻塞源事件只暂存（reason `Hozo not ready: judge/prepare not configured`），不产生 allocation / prepared / 注意力卡片；阻塞来源决策不被认领，留在来源原生界面。未就绪时手工 `prepare`/`disclose`、`/api/disclose`、CLI `judge` 与启动 repair 也拒绝或跳过。**就绪后**：daemon tick 以有界批次让暂存项先经过 Judge 与（已配置时的）Prepare 评估，随后自动释放进正常生命周期（复用已保存 Judge、释放时重算 allocation，写 `held_eval`/`allocation`/`distinction`/prepared/`held_release`）；旧版 `A_attn unavailable ...` 记录通过追加新 judge/allocation revision + `held_transition`（by `a_hozo`）收编，旧事件不改写；评估/收编失败追加 `held_transition outcome=needs_repair` 并以可见异常记录（`held-needs-repair`）呈现。就绪后 Today 的 ready strip 不再显示暂存；仍持有（未就绪）时可由页面手动归档暂存（`POST /api/held/archive`），`POST /api/held/release` 保留为显式释放路径；同一 held id 重复投递不会自动分配。 CLI 的 `inbox` 同样隐藏 held/legacy 行，`prepare`/`disclose`/`act`/`defer`/`resurface`/`rejudge` 等修改命令会拒绝未释放的 held 或只读 legacy id。`/api/autonomy` 与 `/api/status` 的 `modelReadiness { judge, prepare, ready }` 暴露各阶段状态，`/api/status.held` 暴露暂存计数；Settings → Autonomy 显示「Hozo 未就绪」原因且所有能力/逐项动作授权为未生效（仍可撤销授权/调配置等级）。

### 策略（Policy）与健康检查

- `attention/policies.yaml` 是策略目录（规则说明、作用域、reviewAt、retireIf、rationaleRefs、退役记录）；当前运行语义由代码按 policy id 实现，不是 YAML 文本解释器。**有效门 = Frame 明确列出该 id ∧ library status 为 active ∧ 运行时有实现（effective）。** `maintainPolicies` 会在 daemon 启动 + 至多每小时的 tick 与 `pnpm attention policy maintain` 中维护这些条件：Frame 确认列表与 active+implemented 集合核对并清理失效项。
- 当前运行实现：P-ATTN-02 进入 autonomy 的 low-risk/self-heal 门，P-ATTN-04 进入合并门；P-ATTN-01（never 边界标签）、P-ATTN-03（delegate 映射）与 P-ATTN-06（return/reject-pseudo）没有会改变处置的运行时消费者，已由 A_attn 自主退役（retired，保留 retiredBy/retiredAt/reason/supersededBy；默认库与 work Frame 不再确认）。旧的 reject_pseudo 能力不再报告为 capability，也不再 granted。
- `pnpm attention policy` 或 `GET /api/policies` 可查看 confirmed / implemented / effective、ledger 派生的 hitCount/lastHit 与 health 候选（unimplemented、library-inactive-confirmed、not-in-library、review-due）。`pnpm attention policy outcomes [--json]` 与 `/api/policies` 每项的 `outcome` 字段只读汇总每个 policy 命中关联请求的后续状态、acted/ignored、归档、最新 disposition 与 resolution/receipt；合并请求的 hit 归到最新 allocation 的 anchor/unit 汇总并保留 `anchorId`，同一 unit 的结果只计一次（`outcomeRequests`）。hit 与 outcome 是后续审计证据，不代表因果或价值。health 不是终点：`pnpm attention policy maintain [--dry-run]` 与 daemon 自主运行会退役无消费者的 active 声明、到期复审已实现策略、清理失效 Frame 确认；写 `.bak` 并记录动作，health 列出维护后仍需语义判断的问题。
- 策略库生命周期由 A_attn 自主维护（记录、复审、退役无消费者声明、清理失效确认），不再逐项请求 owner；改变处置语义/边界/权限的策略变更新增或变更仍需 owner 确认。retireIf 的文字条件作为审查证据，不自动执行；policy 命中→最终处置的只读汇总已提供（`policy outcomes`），自动回流/写 memory/DC 仍需 Owner 授权，尚未实现。

## 3. 源：请求从哪来

内置源（首次运行默认关闭）：

| 源 | 读取 | 接入方式 |
|---|---|---|
| Claude | `~/.claude/projects` transcript；安装受支持事件的 Hozo http hook 后还有 hook 事件 | Sources → Enable；审批需 PermissionRequest 的 http hook；提问需 PreToolUse 与 PostToolUse 的 AskUserQuestion-only http hooks；回复需本机 Claude CLI 存在且版本 ≥ 2.1.259 |
| Codex | `~/.codex/sessions` transcript（只读；需已配置的会话路径存在）；另可只附着正在运行的 Codex 共享 app-server（自动检测其控制 socket，用于命令/文件变更审批、结构化提问回答与 transcript 回合结束卡回复） | Sources → Enable（自动附着，不启动/停止 Codex daemon） |
| DSH | DSH host plugin 转发的事件（观察 / 审批 / 提问 / 回复） | Connect DSH 安装插件并在 DSH profile 注册，然后 Sources → Enable；审批 / 提问 / 回复写路径还分别需要在插件设置中显式 opt-in |

自定义源（AgentOS 等）：Sources → **Add source**：

| 字段 | 说明 |
|---|---|
| id | 小写 id，如 `agentos` |
| path | JSON 数组 / JSONL 文件 |
| adapter | `json_array` 或 `jsonl` |
| key | 条目唯一键，如 `dispatchId` |
| summary / status | 字段映射 |
| backfill | 勾选 = 首次拉取读入已有条目；之后只读新条目（不会每 tick 重放） |
| reply（可选） | 本地追加回复文件（绝对路径、普通文件，不能是符号链接；不能通过大小写/符号链接/硬链接别名指向或位于任一来源读取路径/目录内；各来源回复路径唯一）。配置后，到期卡片上的来源 `options` 或（来源未提供选项时）Hozo 的 M10 价值路径可点击；点击写入该文件并记本地「已写入回复文件（发起方未确认）」。不是审批/执行，无来源回执；Source Bridge CLI/MCP 可读取。 |

源添加后不需要重启；daemon 下一次 tick 重新读取 `sources.yaml`。源状态记录在 `workspace/state/sources-status.json`（last pull / count / error）；读取失败时 Sources 会显示红色 **error** chip，详情看 `app-daemon.log`。
 - 源文件按行游标读取：只消费完整且可解析的记录。遇到坏 JSON 或缺 key 时，该源停在这一行并在 Sources 显示错误（不会静默跳过后续记录）；文件末尾未写完的半行会等补齐后在下一次 tick 读取。修正文件后游标从停下的位置继续，不需要重新 backfill。

源可以 **Disable**；自定义源可以 **Remove**。内置 codex / claude 只能 Disable，不能 Remove（删掉也会被默认配置补回）。

- **自定义来源的显式选择与 Hozo 路径回传（Source Bridge）**：请求条目可带 `options`（1–6 项 `{ id, label, description? }`；Source Bridge 的 MCP/CLI 会生成这些字段）。只有在来源配置了独立 `reply.path`、来源启用且卡片到期时，选项才显示为按钮；没人点击就不会产生答案。若来源未提供 options、最新 Judge 判定 `value_tradeoff` 且给出至少两条 M10 路径，Hozo 也会把自己的路径显示为按钮（来源选项优先；路径 id 内容寻址，之后的判断替换路径时旧 id 的新点击会 fail closed，已有答案的重试仍可成功）。点击后 Hozo 只写所选到该本地回复文件（一行 `hozo.bridgeChoice.v1`，带 `optionSource`/`description`/`recommended` 等字段），并在 ledger 记本地 `bridge.choice`/`submitted`/`verbLabel` 与 acted，界面显示「已写入本地回复文件（发起方未确认）」。来源读取文件保持只读；没有 agent ack 回传，因此这不是来源回执、不是审批或执行授权。选择与普通「收下」共用投放预算门槛：卡片尚未有 delivery 时，预算不足会要求 Owner 在浏览器确认后才以 `override: true` 记录投放，已有 delivery 不重复计入。未到期请求不显示按钮，写接口也会拒绝新的选择（已有答案的重试/修复除外）。回复文件也是本地敏感文件（可能含 Owner 尚未被读取的选择），不要提交到公共仓库；Source Bridge 的 `hozo_wait_for_decision` / `cli wait` 以 `sourceKey`（即提交时的 `attentionId`）读取它，超时只表示还没有答案。完整回路、各来源回传通道与同类缺口见 [注意力回路](DECISION-LOOP.zh-CN.md)。

- **AgentOS 目前只读**：harness-os 没有公开的决策回写接口。interrupted 调度仍会显示，但只有「AgentOS 决策通道不可用」提示（指引去 AgentOS 原飞书卡片 / 话题自行处理），Hozo 不提供恢复 / 终止按钮，也不会向 AgentOS 写入决定；旧的 `HOZO_AGENTOS_ATTENTION_*` 环境变量不再需要也不再生效。

- **DSH**：**Settings → Connections → DSH** 面板的 **Connect DSH** 把插件装到 DSH home 下的 `plugins/dsh-hozo-attention`（默认 `~/.dsh/plugins/dsh-hozo-attention`；`DSH_HOME` 非空时使用 `$DSH_HOME`，插件、安装器与矩阵探测使用同一解析）；面板检测 DSH profile 注册，显示 `installed · registered` / `registered: desktop`。未注册时会显示/复制命令（如 `dsh plugin --profile desktop add <target>`），在 DSH 中运行一次。**Settings → Sources** 里 DSH 行有 enable / disable 开关和只读的能力摘要；能力是否可用以矩阵中的接入条件为准。
- **飞书**：live 未接（只有 normalizer / fixture）。

### 三源能力矩阵（当前实现，只读发布）

这张表是实现事实的只读发布，不是新的动作开关：不支持或未接入的能力不会产生按钮，也不会参与 A_hozo 的判断、路由、权限、回执或动作。来源能力以 `src/attention/core/source-capabilities.ts` 的 manifest 为单一真源；运行时状态只根据当前 sources 配置与接入事实（Claude 能力级 hooks / CLI 存在与版本、Codex 已配置 transcript 路径存在、Codex 共享 app-server 控制 socket 存在且 Hozo daemon 当前已附着（只读探测；单独 socket 存在不算已连接）、DSH 插件安装与注册及插件设置中的能力级 opt-in）合成；独立 CLI/UI 没有 daemon 的实时附着状态时，Codex 审批与提问保持「需接入」，不会因为看到 socket 文件就标为可用。「证据 / 回执含义」列是该能力可用时能产生的静态证据 / 回执类型，不是“现在已收到回执”的声明；需要接入或已停用的能力同样会列出其规范类型；UI 能力摘要不显示证据值，实际回执仍只来自已记录来源 resolution / ack。

| 来源 | 能力 | 支持度 | 接入条件 | 宿主限制与边界 | 证据 / 回执含义 |
|---|---|---|---|---|---|
| Claude Code | 观察 observe | 支持 | 启用来源；配置的 transcript 路径存在，或已安装至少一个受支持事件的 Hozo http hook（Stop / SubagentStop / Notification / PermissionRequest / StopFailure / Interrupt 之一；非 http 或未知事件不算） | 只读轮询会话记录，不写回来源；hooks 只补充事件 | 来源事件（session 记录 / hook 事件）；不是动作回执 |
| Claude Code | 审批 approval | 支持 | 启用来源；PermissionRequest 事件存在指向 Hozo `/hook/claude` 的 http handler（只有 Stop 或非 http handler 不算） | 只响应 PermissionRequest 类 hook 审批；超时或没有 Hozo 决定时不返回 hook 决定，保留 Claude 原生权限提示 | 阻塞 hook 的 HTTP 响应；没有独立来源 ack，hook 响应不等于工作已继续或已交付 |
| Claude Code | 提问 question | 支持 | 启用来源；`PreToolUse` 与 `PostToolUse` 两个事件上各有一个指向 Hozo `/hook/claude` 的真实 `type: "http"` handler，且所在 entry 的 matcher 必须正好是 `AskUserQuestion`（两个事件都要；只有其中一个、matcher 为空或其他工具、非 http handler、未知事件或畸形配置都不算） | 交互 TUI 可用；非交互 `-p` 模式需 permission host（如 `--permission-prompt-tool`）才提供 AskUserQuestion，`--permission-prompts none` 会移除；Hozo 不改 Claude 启动参数；Claude subagents 不可用；超时、取消、客户端中断或无效/不完整输入返回 `{}` 无决定并交回 Claude 原生权限/提问流程（不返回缺答案的 allow）；`PermissionRequest` 中的 AskUserQuestion 不被 Hozo 认领；回答先记 `submitted`，仅当同一进程收到匹配 `session_id + tool_use_id` 且 `tool_response.answers` 与 Hozo 提交的 answers 完全一致的 PostToolUse 才升级为 `succeeded`（`tool_executed`）；不代表显式审批 ack、模型采纳答案或任务完成 | 静态类型 `tool-executed`：匹配的 PostToolUse 工具执行证据（来源工具带这些答案执行）；不是显式审批 ack、不代表模型采纳答案或任务完成；也不代表当前已收到回执 |
| Claude Code | 回复 reply | 支持 | 启用来源；存在可观察来源（transcript 路径存在或受支持 http hook 已装）；本机 Claude CLI 可执行文件真实存在且 `--version` 可解析为 ≥ 2.1.259 | 只回复主代理的 Stop 家族卡片（Stop hook 或带可用 session/cwd 的 transcript 回合结束）；回复前校验同一 session 的 init/result、结果成功与退出码；超时/无结果保持未确认且不自动重试 | 经校验的 CLI 运行结束（validated run）；`succeeded` 只证明续跑进程成功结束，不代表工作已交付或验证 |
| Claude Code | 回执 receipt | 部分支持 | 同回复：启用来源；存在可观察来源；Claude CLI 存在且版本 ≥ 2.1.259（只有回复路径产出回执） | 回复有经校验的 CLI result；权限审批没有独立来源 ack，hook 响应不代表已交付 | 仅回复路径有 validated run 回执；`succeeded` 只是运行结束 |
| Codex | 观察 observe | 支持 | 启用来源；至少一个已配置的 Codex 会话路径存在（无路径或路径不存在都不观察） | 只读轮询 transcript 的 task_complete / turn_aborted 回合事件；不写回 | 来源事件 |
| Codex | 审批 approval | 部分支持（仅命令执行 / 文件变更） | 启用来源；本地存在运行中的 Codex 共享 app-server 控制 socket（Hozo 只附着，绝不启动/停止/重启 Codex daemon、updater 或插件）；Hozo daemon 当前已完成 initialize 并通过 `thread/loaded/list` + `thread/resume` 订阅该 daemon | Hozo 附着时声明 `experimentalApi:true`（为接收实验性 server requests），未知实验性请求仍留给原生/其他客户端、不自动响应。审批能力仅认领 `item/commandExecution/requestApproval` 与 `item/fileChange/requestApproval`；`item/permissions/requestApproval`、`mcpServer/elicitation/request` 及其他类型保持 Codex 原生界面（`item/tool/requestUserInput` 只由单独的提问能力处理）。多客户端共享同一请求广播，先回答者生效；Codex 原生界面可能同时显示同一请求。Hozo 只在用户点击后发送 `accept` / `decline`，不自动批准/拒绝/回答/超时，也不发送 `acceptForSession` 或 execpolicy/网络扩权。`serverRequest/resolved` 只清除 pending（可能由其他客户端先答或回合清理），不是成功；只有匹配 thread/turn/item 的 `item/completed` 状态才结算。无控制 socket 时继续只读 transcript 轮询，连接失败/断开有限退避重试并在关闭或来源停用时清理。 | 静态类型 `item-outcome`：匹配的 `item/completed` 结果（Hozo accept + completed 记为来源执行了已批准的项，不代表任务完成/交付；Hozo decline + declined 记为来源已拒绝该操作；相反/失败/其他状态记为失败，回合结束无结果/连接断开/明确 TTL 记为未确认）。`submitted` 无成功回执；`serverRequest/resolved` 单独不证明任何成功。 |
| Codex | 提问 question | 部分支持（仅 `item/tool/requestUserInput`） | 启用来源；本地存在运行中的 Codex 共享 app-server 控制 socket（只读探测，Hozo 只附着，绝不启动/停止/重启 Codex daemon、updater 或插件）；Hozo daemon 当前已完成 initialize（声明 `experimentalApi:true`）并通过 `thread/loaded/list` + `thread/resume` 订阅该 daemon | 仅由来源会话触发：Plan 模式（发起回合的客户端声明 `experimentalApi:true` 且 `turn/start` 带 plan 协作模式）或 Default 模式且开启 Codex 的 `default_mode_request_user_input`；Hozo 无法静态确认当前模式，也不修改 Codex 配置、feature、模式或回合。多客户端广播，先回答者生效；来源清除 pending（可能由其他客户端先答或回合清理）时 Hozo 清卡并记 `returned_to_source`，不记 `submitted`。任一问题 `isSecret:true` 或结构非法（无选项/空问题/重复 id 等）不认领、不显示、不回答，留给原生/其他客户端（实测 0.179.0 该请求恒为 `isSecret:false`）。`excludeSessionIds` 按 threadId 匹配；`excludeCwd` 按 `thread/resume` 返回并缓存的 thread cwd 匹配（requestUserInput 参数本身不带 cwd，线程卸载/断开/停止时清空缓存）；配置了 `excludeCwd` 但该线程 cwd 未知时不认领（fail-closed），被排除目录/会话的问题保留原生提问，不入库、不显示、不回答。Codex 提问没有 multiSelect：每题只能答一个选项；只有来源设置 `isOther:true` 才显示并接受自定义文本，`isOther:false` 时隐藏并拒绝自定义。用户显式回答后 Hozo 把 `{answers:{questionId:{answers:[value]}}}` 写回同一 JSON-RPC id（数字/字符串 id 按类型关联），先记 `submitted`（无答案文本、无回执）；Codex 对提问不发出 `item/completed`，所以随后的 `serverRequest/resolved`（或回合结束、连接断开、明确结果窗口、daemon 重启）终态化为 `timeout` + `codex-answer-unconfirmed`（未写回时 `returned_to_source`：`codex-question-cleared` / `codex-answer-not-submitted` / `codex-connection-lost`）。真实 host 可能把答案放进下一轮模型输入，但 Hozo 观察不到，绝不声称答案被采用或任务成功。问题从不被 actionGrants/M10 自动回答，不提供 quick-grant；等待期间不会被 30 秒通用 sweep 误杀。 | 静态类型 `request-resolved`：仅来源 `serverRequest/resolved` 清除 pending 的事实；没有 `item/completed`，不证明答案被采用/消费、模型使用或任务完成/交付。 |
| Codex | 回复 reply | 部分支持 | 启用来源；本地存在运行中的 Codex 共享 app-server 控制 socket（Hozo 只附着，绝不启动/停止/重启 Codex daemon、updater 或插件）；Hozo daemon 当前已附着并订阅 | 只对真实的 transcript 回合结束卡（task_complete / turn_aborted）可回复，审批、提问与任意手工请求不是目标；只回复 transcript 映射到的既有线程（rollout session_meta.payload.id；旧卡缺少时仅按已附着线程的唯一 sessionId 映射，否则 fail-closed），绝不新建线程/会话（不 thread/start，只对未加载线程 thread/resume）；发送前用只读 thread/read 确认空闲，活动线程直接拒绝（0.179.0 会把活动回合的 turn/start 并入当前回合；Hozo 不 steer、不排队，空闲读取与 turn/start 之间无法原子化）；仅显式用户动作，不自动回复/审批；仅发前失败可用同一 replyId+正文重试，超时/断连/重启/来源停用/未知状态/输入被并入其他回合一律未确认且不自动重试；回复正文不可变；协议声明的 turn-outcome 只证明回合结束，不代表任务交付、验证或模型采纳 | 关联的 turn/completed（同一 threadId+turnId）状态；completed 只表示新回合结束，failed/interrupted 记为失败，其余为未确认；不是来源回执 |
| Codex | 回执 receipt | 不支持 | — | 没有来源回执，也不会伪造回执 | 无 |
| DSH | 观察 observe | 支持 | 启用来源；DSH host plugin 已安装且在至少一个 DSH profile 注册 | 只接收插件转发的事件；`turn_end` 的完成声明是来源自述，不等于交付 | 来源事件 |
| DSH | 审批 approval | 支持 | 启用来源；DSH host plugin 已安装且已注册；插件设置文件（DSH home 下 `hozo-attention.json`：`DSH_HOME` 非空时用 `$DSH_HOME/hozo-attention.json`，否则 `~/.dsh/hozo-attention.json`；安装、插件与矩阵探测同一路径）中显式设 `approvals: true`（默认关闭，安装不会开启） | 插件阻塞审批 + 插件 ack；超时或放弃时交回 DSH 原生流程（`returned_to_source`），保留原生审批界面，不伪造决定 | 来源 ack；只证明来源插件收下了答复，不代表工作已交付 |
| DSH | 提问 question | 支持 | 启用来源；DSH host plugin 已安装且已注册；插件设置中显式设 `questions: true`（默认关闭，安装不会开启） | 插件提问 + ack；审批 / 计划评审（approval / plan-review）意图保留原生呈现，不由 Hozo 认领；超时交回原生流程并保留原生提问界面 | 来源 ack；不代表工作已交付 |
| DSH | 回复 reply | 支持 | 启用来源；DSH host plugin 已安装且已注册；插件设置中显式设 `replies: true`（默认关闭，安装不会开启） | 插件领取/ack 后，`accepted` 只表示 DSH 收下了提示，不等于完成；只有关联到同一回合且 `reason=completed` 的 turn/end 才算完成；不代表工作已验证 | 关联 turn/end（回合结束） |
| DSH | 回执 receipt | 支持 | 启用来源；DSH host plugin 已安装且已注册；插件设置中 `approvals` / `questions` / `replies` **至少一个**显式为 true（任一通道即可，不是三个都必须；默认全部关闭） | 插件 ack / 关联 turn end 是真实来源证据，但不代表工作已交付或验证 | 静态类型 `source-ack-or-turn-end`：审批 / 提问通道为来源 ack，回复通道为关联 turn end（仅 replies 也如实报告双可能类型）；取决于开启的通道，不代表当前已有回执 |

**接入、opt-in 与撤销**：

- 所有源都需要在 **Settings → Sources** 打开开关（写入只读同意），或 CLI `pnpm attention enable <claude|codex|dsh> --yes`；关闭开关即撤销该源的读取/事件处理（`Sources` 行的开关；自定义源还可 Remove）。内置源不能 Remove。
- DSH：`pnpm attention integrations install dsh --yes` 或 **Settings → Connections → DSH → Connect DSH** 安装插件；按面板提示在 DSH 中用 `dsh plugin --profile <profile> add <target>` 注册；`pnpm attention integrations uninstall dsh --yes` 卸载插件。插件未安装或未注册时，DSH 的能力显示为「需接入」，不会冒充可用。**安装/注册插件与 Sources 开关不等于启用写路径**：安装只写 `excludeCwd` / `excludeSessionIds`，`approvals` / `questions` / `replies` 默认都是 false，需要分别在插件设置文件（DSH home 下 `hozo-attention.json`：`DSH_HOME` 非空时优先 `$DSH_HOME/hozo-attention.json`，否则 `~/.dsh/hozo-attention.json`；安装、插件与矩阵探测使用同一解析）中显式设为 `true`（只在字符串/数字等其他真值时不算，必须布尔 true）。对应关系：`approvals: true` 解锁审批与回执通道；`questions: true` 解锁提问与回执通道；`replies: true` 解锁回复与回执通道；回执（receipt）要求三者至少一个为 true。撤销方式：把对应字段改回 `false`（或移除该字段，重启/下次探测后回到「需接入」）、卸载插件，或关闭 Sources 开关禁用来源。未 opt-in、缺失或畸形配置时对应能力保持「需接入」，不会冒充可用；审批/提问超时或未获决定时 Hozo 返回原生回退（不伪造决定），回复的 `accepted` 与 turn end 语义见上表。探测只读该设置文件并只输出布尔事实，不在 API/UI 暴露配置路径或内容。
- Claude hooks：源启用且 daemon/CLI 启动时会刷新已安装的 hooks；也可运行 `pnpm attention integrations install claude --yes` 安装，`pnpm attention integrations uninstall claude --yes` 撤销。默认安装覆盖原有六个事件（Stop / SubagentStop / Notification / PermissionRequest / StopFailure / Interrupt）以及两个仅以 `AskUserQuestion` 为 matcher 的提问事件 `PreToolUse` / `PostToolUse`（PreToolUse 超时 600s、PostToolUse 10s、PermissionRequest 600s、其他 10s）；安装/更新会移除旧配置里空 matcher 或宽/其他 matcher 上的 Hozo 提问 handler 并写入/保留 `AskUserQuestion` entry（即使已存在正确 entry 也清理宽 entry；保留用户自己的 hooks），卸载只移除 Hozo handler，不会把 PreToolUse 变成所有工具的通用拦截。能力探测按事件、matcher 与 handler 类型区分：审批只认 PermissionRequest 事件上指向 `/hook/claude` 的真实 `type: "http"` handler；提问要求 `PreToolUse` 与 `PostToolUse` 两者都有这种 handler 且所在 entry 的 matcher 正好是 `AskUserQuestion`；观察认六个受支持事件中任一真实 http handler；只有 Stop、非 http handler、错误/空 matcher、未知事件、畸形配置或非数组结构不会启用对应能力。Claude CLI 由本机安装（`HOZO_CLAUDE_BIN` 可指定可执行文件），Hozo 会检查可执行文件真实存在且 `--version` 可解析为 ≥ 2.1.259；不存在、旧版本或版本探测失败按「需接入」处理，只报告布尔结果，不在 API/UI 暴露路径。
- Codex：只读 transcript 观察需要启用来源且至少一个已配置的 Codex 会话路径存在；没有可用路径时为「需接入」。审批（仅 commandExecution / fileChange）与结构化提问需要启用来源、运行中的共享 app-server 控制 socket（`CODEX_HOME` 下 `app-server-control/app-server-control.sock`，只读探测）且 Hozo daemon 实际已附着并订阅（`/api/status.integrations.codex` 报告 `socketPresent` / `attached` / `lastError` 摘要、只读的 `subscribedThreads` 数量以及 `experimentalApiDeclared`）；Hozo 附着时声明 `experimentalApi:true` 以接收实验性 server requests，但不因此自动响应未知请求。Hozo 只附着已运行的 daemon，不启动/停止/重启它，不碰 updater 或插件。没有控制 socket 或尚未附着时审批与提问都显示「需接入」，Settings → Sources 的 Codex 行显示 `app-server attached` / `app-server not attached` / `app-server daemon not detected`（中文对应「已附着 / 未附着 / 未检测到 app-server daemon」）。审批卡沿用现有「允许一次 / 拒绝」按钮与 `/api/resolution`，不提供 quick-grant/自动放行，M10/actionGrants 不会自动回答 Codex 审批。审批写回先记 `submitted`，仅由匹配的 `item/completed` 状态结算为 `succeeded`（`codex-approved-item-completed` 或 `codex-declined-item-declined`）或非成功/未确认（`codex-item-declined-after-accept`、`codex-item-completed-after-decline`、`codex-item-failed`、`codex-item-status-other`、`codex-outcome-unconfirmed`、`codex-request-cleared`、`codex-decision-not-submitted`、`codex-connection-lost`）；等待长命令期间不会被 30 秒通用 sweep 超时，但超过明确的结果窗口（默认 60 分钟）或连接断开/来源停用会记为未确认/退回来源，之后迟到的 `item/completed` 不会把旧记录升级为成功。daemon 重启后遗留的旧 `submitted` 会在启动/首次 tick 立即终态化为 `timeout` + `codex-outcome-unconfirmed` 回执（即使 Codex 源已停用或 attacher 未连接），关闭卡片并解除归档阻塞，绝不升级为成功/批准；通用 sweep 超时也会带上同一终态回执。结构化提问卡复用现有完整答案表单与 `/api/resolution`（不显示 quick-grant，问题从不被 actionGrants/M10 自动回答）：仅认领可见、非 secret、带选项的 `item/tool/requestUserInput`；`isOther:false` 时 UI 不显示自由文本且服务端拒绝自定义回答；`isSecret:true`、空问题、无选项、重复 id/label 等非法结构不认领（实测 codex-cli 0.179.0 的请求恒为 `isSecret:false`、`isOther:true`）。回答写回同一 JSON-RPC id（数字/字符串按类型区分），成功后只记 `submitted` + 无答案文本的 `choice`；Codex 对提问无 `item/completed`，`serverRequest/resolved`（或回合结束、断开、结果窗口到期、重启）终态化为 `timeout` + `codex-answer-unconfirmed`，未写回则 `returned_to_source`（`codex-question-cleared` / `codex-answer-not-submitted` / `codex-connection-lost`）；不声称答案被采用；答案文本不进入 ledger/summary/evidence/日志/错误。重启后遗留的旧提问 `submitted` 与未决提问请求会分别被终态化为未确认/退回来源，关闭卡片并解除归档阻塞。**Codex 回复（部分支持）**：只有真实的 Codex transcript 回合结束卡可回复；Hozo 从 rollout `session_meta.payload.id` 取真实 threadId（旧卡没有时仅用当前已附着线程的唯一 thread.sessionId 映射，找不到或不唯一就 fail-closed 返回 thread_map_unavailable，不猜）；发送前要求来源启用且 daemon 已附着，并用只读 `thread/read` 确认 `status.type==='idle'`；未加载的线程先 `thread/resume` 再读取确认，绝不 `thread/start`、不接管活动回合。活动线程（status active / systemError / 无法确认）在发送前拒绝并返回 409/502 与明确 code，不调用 `turn/start`；daemon 记录 `failed`（仅这些发前失败可显式用同一 replyId+正文重试）。发送只做一次 `turn/start`（threadId + [{type:'text', text}]，不传/不依赖 clientUserMessageId，不 steer/不排队），收到 turnId 才进入 `running`；仅当真实 `turn/completed` 的 threadId+turnId 匹配且状态 `completed` 时进入 `succeeded`（UI「Codex 已回复（回合结束；不代表工作已交付验证）」）；`failed`/`interrupted` 记为 `failed`（不可用同一 replyId 重试）；turn/start 被 RPC 拒绝记 `failed`（turn_start_rejected，可重试）；请求超时、连接断开、daemon 关闭、发送中停用来源、无效响应、未知状态或返回的 turnId 在请求前已出现（输入可能被并入活动回合）记 `unconfirmed`，永不自动重试且同 replyId 重提交返回 409 `reply_unconfirmed`。HTTP API 不把未确认结果当成功：即使记录已持久化，`POST /api/codex/reply` 仍返回 409 且顶层 `ok:false`、`code`（如 `turn_start_timeout`/`turn_not_created`）、`error`、`retryable:false`、`unconfirmed:true` 并附 `reply`；只有 running/succeeded 或幂等重放返回 2xx/`ok:true`。重复点击/同文本幂等返回同一 replyId、不产生第二个 turn；同一 item 只允许一条回复记录；同一线程有回复进行中时再次回复被拒（thread_active）。重启时遗留的 `submitting`/`running` 记录在启动时转 `unconfirmed`（daemon_restart），旧 item 已有终态回复则不重发。`POST /api/codex/reply` 认证、校验 archived/目标卡/正文长度（≤4000 字符）/idempotency；`/api/status.codexReplyAvailable` = 来源启用且实际已附着；UI 在 focus 卡与其它窗行显示「处理 / 回复 Codex」折叠入口（审批/提问卡没有回复入口），未附着或来源停用时只显示不可用说明且隐藏表单/重试。独立回执仍不支持，拒绝伪造回执。
- 查看同一份矩阵：**Settings → Sources** 每个源行的「能力」可折叠摘要（中英文随界面语言切换，只读、无新增按钮）；CLI `pnpm attention sources capabilities [--json]`；`GET /api/status` 的 `sourceCapabilities` 字段（只含稳定代码与状态，不含路径或 token）。矩阵状态是可用 / 需接入 / 已停用 / 不支持；读取源配置或接入信息失败时按已停用或需接入降级，不崩溃、不伪造支持。DSH 回执的 opt-in 条件是单个 OR requirement（代码 `dsh-receipt-channel-opt-in`：approvals / questions / replies 任一为 true），不会把三个字段写成三个都必须。
- 矩阵仅用于事实呈现：不是 A_hozo 判断的前置筛选器，不改变路由、Judge、Prepare、权限、回执或动作可用性；用户能看懂的「支持 / 部分 / 不支持」与安装条件不替代各章的实际行为，实际动作仍以既有权限与回执规则为准。证据 / 回执列是静态规范类型（能力可用时能产生什么证据），不代表当前已产生或已获得回执；实际回执只在已记录来源确认时成立。
- 重启/重复投递与回执可靠性（G1 共用契约）：daemon 重启后，上一进程遗留的 DSH approval/question、Claude permission/question 待决请求不再保留无按钮的悬挂卡——从未交付决定的记为 `returned_to_source`（回原生活动，不写决定/回执）；无法由本进程再确认的已提交决定（Claude 的 hook 响应/PostToolUse 证据映射在内存；DSH 超过 30 秒 ack 窗口）记为 `timeout` + `unconfirmedAfterRestart` 终态标记（保留用户动作，仅用于解除归档阻塞；绝不算成功，普通 ack 超时仍按原规则阻塞归档）。Codex 有自己的重启恢复。Claude AskUserQuestion 同一 `session_id + tool_use_id` 的重复 PreToolUse 投递会附着到原待决问题并返回同一答案，不写第二条账本记录、不取消原请求；门已消失后到达的重复投递返回 `{}` 留在原生流程。DSH 插件的审批/提问 ack 在失败时有界重试（审批最多 3 次、提问最多 2 次，同 resolutionId/outcome）；仍失败则保留 submitted/timeout，绝不伪造成功。DSH 提问只认领阻塞式 ask()（带 wait 的定时提问留在原生 UI）；DSH 回答 `handled:true + unavailable` 后宿主是否回退原生 UI 尚未在真实宿主验证（矩阵 limits 已披露）。界面中 resolution 的 `succeeded` 显示为「已确认 / Confirmed」而非「已完成 / Completed」，不表示任务完成。

## 3.5 7 天自用验收（内部，CLI/API）

- 这是内部验收，不在普通 **Settings → General** 中出现：没有 Self-use 面板或 **Start self-use** 按钮。
- 开始：CLI `pnpm attention selfuse start`，或 `POST /api/selfuse/start`（UI 本地 API，需 token）；重复调用不会重置。
- 验收目标：连续 7 天、≥20 条请求、≥3 次 act；0 崩溃 / 0 手改数据 / 0 改代码需人另行记录，tracker 不自动判断。
- 状态：CLI `pnpm attention selfuse status` 显示 `day N/7 · requests X/20 · acts Y/3`；`/api/status` 的 `selfuse` 字段仍返回结构化数据（`targetDays`、`elapsedDays`、`requests`、`acts`、`complete`、`startedAt` 等）。
- 复盘：**Settings → General → Maintenance → Download 7-day report** 仍可下载 7 天摘要；帧配置修改允许。

## 4. 日常使用

**Delivery Brief** 显示：frame / 下一个窗口 / review due、received、当前窗、待处理、无需处理、打断/小时、deep/glance 预算条、已浮现 · 未处理 · 再入、daemon/上次 tick、model readiness / key。源刚拉取完或想看最新状态时，去 **Settings → General → Maintenance** 点 **刷新**。

界面按 **当前窗 / 其他窗 / 观测 / 设置** 分区。**当前窗**只放需要人作注意力处理的事项；**其他窗**放不在当前窗的待处理与只读记录。注意：这两个是**页面名**，不是 Frame.windows 的“时间窗口”；window 仍指你定义的注意力排期窗口。Frame/源/模型配置在 Settings；主题/刷新/下载诊断/下载报告也移到 Settings → General → Maintenance。

**当前窗** 显示 Delivery Brief、**接下来**（当前窗口 deep due 的卡：所有待决来源动作卡 + 最多补足 3 张普通卡）、**速览**（当前窗口 glance/batch due，专用轻量行）和 **最近**。普通速览行有 **延后** 与「**收下（仅本地）**」（收下只写本地 acted，不向来源发送）；DSH 提问 / 有待决选项的行仍由来源动作控制。当前窗 顶部的 **nowSearch** 搜索框覆盖当前窗、已排期、已过期、已延后、无需关注与机器/代理错误类异常记录（已结束与记录不完整项不参与搜索），可按标题或 ID 搜并 **现在处理**（同一用户 Now 权）；搜索命中项按实际分区标注「当前窗」或「其他窗」与分组（如「其他窗 · 已延后 · 来源：你」「其他窗 · 异常记录」），并可直接 **现在处理**。

**其他窗** 页顶部的设置页同款页内二级标签切换六个分组（已排期 / 已延后 / 已过期 / 无需关注 / 异常记录 / 已结束），一次只显示一组；标签显示计数并记住上次选择，支持左右方向键切换，标签下的说明标明当前分组属于 **待处理** 还是 **无需处理**。**待处理** 包含 **已排期**（有未来窗口或日期，到点后会回到当前窗；可 **现在处理**）、**已延后**（有明确返回条件的等待；每项标明 **来源：Hozo** 或 **来源：你**；可 **重新浮现**）、**已过期**（排期窗口已过但仍未处理，不会自动改判为无需关注；可 **现在处理**）。**无需处理** 包含 **无需关注**（不需要你的注意力；只读，可用 **现在处理** 主动接管）、**异常记录**（机器/代理回合错误与记录不完整；只读审计，不算你的待办、不计入未了结、不进入已过期；机器/代理错误类可用 **现在处理** 主动接管，记录不完整项只读、可归档）、**已结束**（已忽略 / 你已处理 / 已代行 / 已打回 / 历史记录；只读，处理方式 与来源回执作为属性显示）。Pull now / 现在处理会生成 human revision（原记录保留）；已拉取的项有 **撤销拉取**。**已延后** 中 **来源：Hozo** 是 Hozo 按静默时段、优先级等先压后（没有窗口承诺，不会自动回来；停留超过 3 天后进入每日注意力债复盘，由 Judge 决定是否浮现，仍可重新浮现）；只有你点过 Defer 的才是 **来源：你**，其有效 `until`（Defer 默认取下一个 deep/medium 窗口开始）到期后自动按 resurfaced 回到当前窗，没有有效 until 时保持延后直到你重新浮现。**异常记录** 是 `kind=error` 的机器/代理状态或记录不完整（缺 allocation/cut、非法窗口日期、非 accept surfaced 等）的只读审计；机器/代理错误类可 **现在处理** 主动接管，记录不完整项不可拉取，只能 **归档**。**已结束** 汇总行按实际结果显示 已忽略 / 已代行 / 已打回 等，并列出处理方式、来源回执 / 来源未确认（如有）/ 仅本地记录 / 合并额外来源；其中只有 `resolution.status=succeeded`（a_attn 还需 allowed）且存在 `receipt.outcome` 才显示「回执」，`submitted` / `timeout` / 未授权 / 无 receipt outcome 显示「来源未确认」，不冒充回执；没有任何 resolution 的才写「仅本地记录（无来源回执）」。可恢复的 DSH/Claude Stop 在「已结束」中提供明确标注的「恢复性回复」入口（只发送给来源会话，不改变已结束记录，也不重新打开请求）；记录不完整（needsRepair）的异常记录不提供来源回复，机器/代理错误类异常记录里可回复的 DSH turn_end 仍提供「处理 / 回复 DSH」入口。旧账本 absorb 记录只以只读历史记录兼容读取，不进入待处理分组，也不提供活跃动作。

**Inbox 卡片**：

- **主读（判断结论优先；卡片与所有窗口的行一致）**：有判断结论（prepared）时，标题就是结论（如「低 re-entry cost」）；没有结论但 Judge 给出理由时，标题用判断理由。其余判断详情、判断理由、还需要补充 / 可选方案 / 建议（由你决定）/ 判断说明、紧急依据、上次处理与处理方式 / 来源回执作为默认可见的价值块展示（不再折叠）。卡头 meta 是来源 / 类型 / 优先级 / 处置 / 形式 / 可见性 / 年龄与可读原因。
- 需要决定的卡片还展示判断详情：**还需要补充**、**可选方案**（方案 / 影响 / 推荐或备选 / 依据）、**建议（由你决定）**与**判断说明**；有紧急依据时显示 **紧急依据**。被 Hozo 打回来源的记录在「已结束」显示 **已打回** 与「补充依据后退回来源」，来源回执确认后才算已送达。Pack / cut / transform 等原始技术记录收在「来源原文 → 技术详情」折叠里，不出现在主读区。
- **来源声明与核实情况**：当来源声称完成 / 部分完成 / 失败 / 仅进度（例如 DSH `turn_end` 的 `reason=completed` 或正文“已完成 / 测试通过 / 已交付”），Judge 可能记录一条声明判断；卡片主详情区显示 **来源声明**（已完成 / 部分完成 / 失败 / 仅进度或状态）与 **核实情况**（来源自述（未独立验证） / 上下文有佐证（非独立验收） / 与上下文证据矛盾），只有 Judge 从该请求提供的来源文本（摘要或完整证据）中逐字核对到真实原文片段时，才会显示「上下文有佐证（非独立验收）」或「与上下文证据矛盾」；否则只显示「来源自述（未独立验证）」。自由文本说明仅作审计数据，不在卡片主读区显示。它只是呈现 / 审计信息：不改变分类、M10 或紧急判断，不会自动核实、自动回复或写回，也不代表已验证交付或来源回执；旧请求或没有声明时不显示，不新增按钮或动作。
- **待处理动作**：有真实待决（DSH 审批 / 提问、Claude 权限 / 提问）时，选项按钮 / 提问表单位于判断详情与补充依据之后（卡片底部动作区），仍是源回写；DSH 审批 / Claude 权限卡还会提供「未来 24 小时自动放行此工具」一次性入口（确认文案列出 capability、工具、24h、当前请求的「允许一次」也会立即提交、来源回执确认前只显示为已提交、撤销边界；取消不写帧也不发送决定）；没有待决来源动作的普通卡只有「**收下（仅本地）**」——只写本地 acted，不发送给来源。 **DSH `turn_end` 卡**不是普通卡：不显示本地「收下」，而是「**处理 / 回复 DSH**」文本框 + 显式按钮；状态依次为 `submitted` → `DSH 已接受（等待）` → 「DSH 已回复（回合结束；不代表工作已交付验证）」，失败显示 `failed` 原因；超时显示「未确认」并区分：`ack_timeout`（DSH 未确认收到，可用同一 requestId 重试）与 `completion_timeout`（DSH 已接受但 30 分钟无完成回执，提示到 DSH 查看，**不允许**同 id 重试）。DSH 的 `completed` 只证明来源处理了 Hozo 发出的回复回合并结束，不代表工作已完成或已验证交付，也不是工作结果的来源回执。「速览」「已排期」「已过期」「已延后」「无需关注」里的 DSH turn_end 行内也有折叠的「处理 / 回复 DSH」入口，Claude Stop 对应「处理 / 回复 Claude」，Codex transcript 回合结束卡对应「处理 / 回复 Codex」（状态为「提交中」→「Codex 处理中」→「Codex 已回复（回合结束；不代表工作已交付验证）」；仅发前失败可用同一 replyId 显式重试，未确认不提供重试）；「已结束」里的可恢复 DSH/Claude Stop 只有明确标注的「恢复性回复」入口（说明只发给来源会话、不改变已结束记录、不重新打开请求）；「异常记录」中记录不完整（needsRepair）项不提供来源回复，机器/代理错误类异常记录里可回复的 DSH turn_end 仍有折叠的「处理 / 回复 DSH」入口。需在插件设置文件（`DSH_HOME` 非空时 `$DSH_HOME/hozo-attention.json`，否则 `~/.dsh/hozo-attention.json`；与安装/矩阵探测同一解析）设 `"replies": true` 并重载 DSH 插件。
- **Defer**：任何 due 的 now/batch 项都可延后 → 进入「其他窗 · 待处理 · 已延后」（来源：你）；UI 把 `until` 设为下一个 deep/medium 窗口开始的 ISO 时间，到期自动按 resurfaced 回到当前窗；没有可用窗口时写入无 until 的延后（不会自动返回，可重新浮现（Resurface））。行内显示 owner、约定返回时间或“未约定有效返回时间”。已处理 / 已结束项拒绝 Defer（409，不写账）；承诺到期已回到当前窗的项可以再次 Defer，新约定覆盖旧 until。
- **Trace**：看该请求的 received → judge → allocation → distinction → surfaced → delivery / action。
- 空闲时 5 秒轮询只原地刷新「更新于 HH:MM:SS」；数据没变不重建 DOM、不重跑整页翻译。手动刷新、动作、切换列表展开、切换视图仍会重绘。语言选择（中文 / English）在轮询后保持。

**来源原文**：每张卡 / 每一行的详情折叠保留来源原文（request.summary）以及原始字段 JSON——这是默认折叠的原始输入。嵌套的 **技术详情** 保存原始路由记录、cut / Pack / transform 等内部技术数据；主读区用用户语言显示判断、建议与处理结果，不显示 Hozo、M10、handle 等内部术语。

**六行桥第 5 行怎么读**：标签是 **【落账】** ——它是 ledger 里已记录的 allocation，不是对未来的“默认”承诺。字段含义：

- `处置=disposition`：hozo 对请求做了什么（accept / reject / return；旧版 absorb 记录只读显示为「历史记录（不投放）」，不再作为新处置产生，也不出现在用户界面的当前操作里）。
- `放行=release`：给请求方的信号（self_heal / wait / n/a），**不是授权能力**；outcome 被 `low_risk_decide` 自动吸收时 `release=n/a`（没有信号，只是记账）；旧版记录里残留的 `release=self_heal` 会显示为 `n/a（旧记录字段 self_heal，非授权能力）`。
- `投放=` 由 `visibility` 派生：`visibility=absorbed` 时显示 `不投放（无需关注）`（旧版 absorb 记录显示 `不投放（历史记录）`）；`visibility=surfaced/listed` 时才按 form 显示 now/batch/defer。
- `visibility=`：实际可见面（surfaced / listed / absorbed）；`【性质/权限】` 里的 `autonomy.capability`（如 `low_risk_decide`）才是本次处置依据的授权能力。
- **来源 class 只是弱先验，只有已配置的 LLM judge 能做语义分类；不存在确定性短语分类器/覆盖。** 仅在 Judge+Prepare 就绪（见上条模型门）且 judge 返回 `outcome` 时，outcome 才可经 `low_risk_decide` 自动进入「无需关注」；DSH burst 合并后会拿最新文本再判一次。模型门就绪但 judge 未运行/调用失败/只有无模型的 rule judge 时，outcome 也不会自动进入无需关注，而是 `accept` 交你判断（`form=now`，理由 `outcome unjudged: present for human`）；模型或 Frame 未就绪时不会自动进入无需关注，非阻塞源事件只暂存为 held（reason `Hozo not ready: ...`），不产生 allocation / prepared / 注意力卡片，阻塞来源决策留在来源原生界面。纯状态同步（`status_sync`）在 `low_risk_decide` 授权下可作为本地记录接受+不投放（理由 `status sync: local record`）；目标受阻、停滞任务等仍按实际决策内容判断与展示。M10 判定与自补对所有 Frame 生效；自动回源只限制这个副作用：判定依据不足且只能由来源补充分析时，可自动把阻塞审批打回来源一次（带方法论、缺失依据、影响与“不要执行”提示，来源真实回执后才算送达；永不自动 allow/execute），前提是来源通道能带内反馈且 Frame 显式授权 `m10.source_return`——`general` 预设默认带该授权（旧 general 无字段仍保持默认），`work` 等手写 Frame 默认不授权、在 Frame YAML 显式授予后才开启；未授权或通道不支持的 Frame 不会自动向来源写回。`/api/status.frame` 只读暴露当前 Frame 的 `capabilityGrants` 与 `capabilityAvailability`（granted/source/reason）。

**强调色**：Settings → General → 强调色，可选 **蓝（默认）/ 青 / 紫**，与背景/边框/按钮整套配色一起切换。

**诊断**（Settings → General → Maintenance）：导出 `hozo-diagnostics.txt`，含版本、路径、指标、源配置、日志尾部；用户目录以 `~` 脱敏。

**报告**（Settings → General → Maintenance）：下载 7 天摘要 `hozo-report-7d.txt`，含 received / delivered / deferred / surfaced、source、bucket、逐日、已延后按来源（Hozo / 你）的统计（报告 debt 字段，与其他窗分类器同源）与 frame review；用于 7 天自用复盘。

关闭窗口后 hozo 仍在托盘运行；窗口隐藏时，只有 **urgent due 数**增加才会尝试发 Windows 通知（需系统允许）。托盘菜单可勾选 **Start at login**。

## 4.1 一张「操作 / 分组」对照表（对应 Charter）

### 分组（都由同一个注意力状态派生）

| 分组 | 派生条件（实现） | 它是什么 | Charter 对应 |
|---|---|---|---|
| **当前窗 · 重点（接下来）** | accept + ds.due 且非 glance（now / urgent / resurfaced）；pulledNow 仅在它晚于最后一次 defer 时覆盖 deferred | 现在需要你注意力处理的卡（最多 3 张） | §11.2 level 0 present；§3.5 六行桥 |
| **当前窗 · 速览** | accept + due + glance（batch） | 当前窗口的轻量速览 | §3.5 batch/glance |
| **已排期** | accept；无 closed terminal；ds.kind=scheduled（未到窗口） | Hozo 已接受，到窗口时会自己出现；可 现在处理。没有具体窗口时不假装已排期。 | §12.3 用户 Now 权、window |
| **已延后 · 来源 Hozo** | accept；无 closed terminal；terminal≠deferred；ds.kind=deferred（form=defer 且没有用户 defer 事件） | Hozo 按静默时段 / 低于优先级门槛 / 额度等先压后；没有窗口承诺，不会自动回来。负责人 Hozo；行内年龄从 allocation 决定时起算；停留超过 3 天后进入每日注意力债复盘（任一仍处于债务的项 >3 天即触发，至多每日一次；sentinel 请求仍经 Judge），不是自动浮现；可随时重新浮现。 | §3 延迟 / resurface |
| **已延后 · 来源 你** | accept；terminal=deferred；最后一次 defer 之后没有更晚的 pulledNow / resurface；且最新 defer 的 `until` 缺失、无效或未到期 | 你主动延后；负责人 你；行内年龄从最近一次 Defer 起算。Defer 默认 `until` = 下一个 deep/medium 窗口开始的 ISO 时间；最新 defer 的 `until` 有效且到期后，读模型按 resurfaced 返回当前窗（不写新 ledger 事件）；带有效 until 的延后不计入注意力债；无有效 until 保持延后并超过 3 天后进入每日债务复盘，直到你重新浮现。可随时重新浮现。 | §3 resurface |
| **已过期** | accept；无 closed terminal；ds.kind=missed，或曾展示过（delivered/surfaced）且窗口已不再 due | 窗口已过仍未处理；曾否到达只是徽标，不另分组。可 现在处理。 | window / delivery 证据 |
| **无需关注** | accept + visibility=absorbed 且有授权（self_heal / low_risk_decide）；旧版非 accept + visibility=listed 的只读记录也归入此组 | Hozo 判断不需要你的注意力；不占当前窗，不是“已排除/已完结”，可 现在处理。汇总行区分 静默时段 / 范围外 / 其他只读 / 状态同步等。 | 交付面关系 |
| **异常记录** | 缺 allocation / request / cut、未知枚举、非法 windowDate、非 accept surfaced；或 `request.kind=error` 的服务端只读异常审计 | 机器 / 代理回合错误状态与记录不完整；只读审计，**不算你的待办、不计入未了结、不进入已过期**；机器/代理错误类可 现在处理 主动接管，记录不完整（缺 allocation/cut 等）项只读、仅归档，原始 request / allocation 保留。 | 技术错误≠人的义务；完整性门 |
| **已结束** | terminal ignored / resolved / delivered；或 a_attn resolution succeeded（allowed 且 authorized）；或旧的无授权 absorb+absorbed | 已忽略 / 你已处理 / 已代行 / 已打回 / 历史记录；只读，处理方式与来源回执作为属性显示。结果与授权：已代行看 resolution.authorization（capability + grantCapability/grantVerb/policyId）；无需关注/已打回的授权来自 allocation.autonomy 或 resolution.authorization。**只有 succeeded（a_attn 还需 allowed）且 receipt.outcome 存在才显示「回执」**；`submitted`/`timeout`/未授权/无 receipt outcome 显示「来源未确认」，不冒充回执；无 resolution 才写「仅本地记录（无来源回执）」。可恢复的 DSH/Claude Stop 提供明确标注的「恢复性回复」入口。 | terminal state / 回执 |

**Pull now 与 Defer 的顺序：** 同一条请求按 ledger 顺序判最后一次意图——先 Defer 后 Pull now → 当前窗；先 现在处理 后 Defer → 「其他窗 · 待处理 · 已延后（来源：你）」。Defer 之后再 Defer 仍是幂等，不会重复记账。

**开发者 API 注记：** `/api/inbox` 的旧数组字段仍保留以兼容旧客户端，但现在跟随新分类器：`items` = 当前窗 due（focus/glance），`scheduled` = 尚未 due（upcoming / missed），`listed` = digest，`autoHandled` = handled；新客户端请使用 `surface.groups` 与 `surface.counts`。`GET /api/inbox` 只读；窗口到达的 `delivery` / `surfaced` 物化由需要 UI token 的幂等 `POST /api/window-arrivals` 完成（UI 每次加载先调用它）；直接调用 API 的客户端若需要到达事件，也应显式调用该 POST。

### “接下来 / 速览”上的按钮实际上是做什么的

| 操作 | 实际行为 | 写到 ledger | Charter 对应 |
|---|---|---|---|
| **Defer / 延后** | 写 defer 事件（UI 默认 `until` = 下一个 deep/medium 窗口开始的 ISO 时间）→ 进入「其他窗 · 待处理 · 已延后」（来源：你）；有效 `until` 到期自动按 resurfaced 回到当前窗；仍可 Resurface。 | `defer` | 延迟/债 |
| **收下（仅本地）** | 普通卡与速览行可用：只写本地 acted 与 delivery；不发送给来源，不声称来源回执；DSH turn_end / Claude Stop / Codex transcript 回合结束卡用各自的处理 / 回复入口。 | `acted`（必要时 `delivery`） | 本地确认 |
| **Trace / 追踪** | 只读查看事件链（received→judge→allocation→distinction→surfaced→delivery/action），不改状态。 | 无 | trace / cut |
| **Regret / 遗憾（已退役）** | 不再让你填 regret 枚举。实际动作（pull-now、显式 unpull、defer、edit）由 `GET /api/learning` 推断为 regret 候选并归因；确认候选后可建立 optimization baseline。预声明的固定评估窗结束后按**注意力结果**验证：推进型假设需要改变的请求出现 `acted`，降级型假设需要 `ignore`；窗内出现反证（推进后 ignore/defer/unpull、降级后 pull-now）则不通过。`delivered` 只作交付记录，不再作为成功标准。 | 推断候选只读；确认后的优化记录 | §3.3 后悔标签归因（cut_I/J/H/window/form） |
| **Pull now / 现在处理** | 对 已排期 / 已过期 / 无需关注 / 可拉回的异常记录 等未处理请求，生成新 human allocation revision + `pulledNow`，立刻拉到现在（原记录保留）。 | `allocation`（revision+1）+ `distinction` | 用户 Now 权 |
| **Undo pull / 撤销拉取** | 追加一个 human revision 恢复拉取前状态。 | `allocation` + `distinction` | Now 权可撤销 |
| **Resurface / 重新浮现** | 将 已延后（来源 Hozo 或你）重新打开，回到可处理面。 | `resurface` | resurface |
| **来源原文** | 展开该请求的来源原文 + source / sourceId / receivedAt / class / priority / deadline / evidenceRefs / grounds 等原字段（默认折叠）；不改变状态。 | 无 | source 覆盖 / 可追溯 |

**常见的混淆：** 「无需关注」不是「排除」：outOfScope / 低风险 outcome / 纯状态同步等在授权下进入「无需关注」（`accept` + `visibility=absorbed`），具体 reason 在行内显示，可随时现在处理；旧版 absorb 记录只读显示为历史记录。「已结束」包含终态记录（已忽略 / 已处理 / 已代行 / 已打回 等），处理方式与来源回执只是属性；授权能力不会改写成“已代决”；未成功的来源处理（如已提交但尚未确认、未确认）即使保留回执结果，也只显示「来源未确认」，不算来源回执。「已延后」的来源：Hozo 不等于来源：你；只有你点过 Defer 才标为来源：你，带有效 `until` 时到点会自动回到当前窗，没有有效 until 时才需要手动重新浮现。「异常记录」包含机器 / 代理回合错误与记录不完整，只读审计，不算待办。来源声明（如 DSH `turn_end` 的 `completed`）与上下文佐证只用于呈现 / 审计，不是已验证交付或来源回执；只有提供来源文本中逐字可核对的原文片段才可标为上下文佐证/矛盾，否则只显示来源自述；只有已确认的 resolution receipt 才是来源回执。`pending` 只是旧的兼容计数（当前窗 due + 已排期 + 已过期，不含已延后），UI 顶部不再用它做主动作数；看 `counts.dueNow`（现在要你处理）与 `counts.open`（未了结，含已延后）对齐新分组。


### 4.1.1 标签与显示字段映射

主读区只显示用户语言；内部实现词和原始记录只留在默认折叠的 **来源原文 → 技术详情**。下面这些标签/字段由固定规则派生，修改文案或条件时请同步本节与 `docs/ARCHITECTURE.md` 的 UI mapping 表。

版式：只有分组（如「已排期」）保留带标题栏的外框；分组内每条请求是扁平行，由左侧 1px 竖轨、圆角分支线和圆点连接（Magpie 式节点连线），不再使用嵌套的单项卡片。「其他窗」用设置页同款的页内二级标签切换六个分组（已排期 / 已延后 / 已过期 / 无需关注 / 异常记录 / 已结束），一次只显示一组；标签显示计数、支持左右方向键切换并记住上次选择，标签下的说明标明当前分组属于「待处理」还是「无需处理」；行内折叠控件（来源原文、处理/回复）保持不变。每条请求的操作按钮统一放在底部动作区（桌面右对齐、窄屏左对齐）：当前窗主卡片先显示判断详情与补充依据，再显示来源选项 / Hozo 路径、审批、提问或处理/回复表单，最后是本地动作；其他窗的行内动作位于处理/回复之后；来源原文与来源选项/Hozo 路径均在判断详情之后。处理/回复的输入区占整行宽度，长输入不会被按钮挤压；DOM 焦点顺序与视觉顺序一致。

| 页面显示 | 数据来源 / 派生条件 | 说明 |
|---|---|---|
| **待补充信息** | `m10.sufficiency = source_analysis_required` | Hozo 判断还缺来源才能决定；同时展示“还需要补充”清单 |
| **需要你选择** | `m10.sufficiency = value_tradeoff` | 有多个合理方案；展示可选方案、推荐与建议 |
| **需要决定** | 无更早匹配的注意力标签；有 `m10` 或请求类型为决定/截止 | 需要你拍板 |
| **等你回复** | 待决来源是 DSH 提问 | 在「接下来」回答；行内只提示 |
| **等你决定** | 来源审批/选项等待你选择 | 允许/拒绝等选项在判断详情之后（卡片底部动作区） |
| **仅知悉** | 分组为「无需关注」 | 低注意力：只保留判断理由标题、标签与元信息 |
| **速览** | 分组为「速览」 | 当前窗轻量项 |
| **异常** | 分组为「异常记录」的技术错误类 | 只读审计 |
| **待修复** | 分组为「异常记录」的记录不完整项 | 只读、仅归档 |
| **紧急** | `urgentBasis` 非空 | 由具体紧急依据授权；会提升标题权重 |
| **重要** | 非紧急、非无需关注/已结束/异常；`allocation.priority ≥ 2` | 优先级标签 |
| **判断详情** | `prepared.content` 除首行外的 `【…】` 分节 | 以“标签—值”行显示关键依据、选项与取舍、风险/不可逆、建议、不回复默认等 |
| **判断理由** | 无结论时作为标题；有结论时显示为条目 | 来自 Judge rationale |
| **还需要补充** | `m10.grounds.missing` | 警示块 |
| **可选方案** | `m10.paths` | 每个方案显示影响、推荐/备选与依据 |
| **建议（由你决定）** | `m10.recommendation` | 由你确认，不是自动决定 |
| **判断说明** | `m10.rationale` | Hozo 给出该建议的原因 |
| **来源声明 / 核实情况** | `claimAssessment`（最新 judge/distinction） | 显示来源声称什么（已完成 / 部分完成 / 失败 / 仅进度或状态）与核实情况（来源自述（未独立验证） / 上下文有佐证（非独立验收） / 与上下文证据矛盾）；只有逐字可核对的来源原文片段才可标记上下文有佐证或矛盾，否则降级为来源自述；自由文本说明仅作审计数据、不在主读区显示；无声明时不显示，不新增动作 |
| **紧急依据** | `urgentBasis` | 只在有具体证据时出现 |
| **上次处理** | `lastResolution` | 状态、动作与回执结果都为用户语言 |
| **处理方式** | `hozoHandle`（经映射） | 如“已接手 / 本地判断 / 按授权代办 / 补充依据后退回来源” |
| **来源回执** | 已确认的 `resolution.receipt.outcome` | 未确认时显示“来源尚未确认”或“仅本地记录（无来源回执）” |
| **来源原文 → 技术详情** | request.summary；bridge、cut、Pack、transform、原始字段 JSON | 主读区默认折叠；技术详情含内部实现数据 |

判断内容中的内部术语在展示时归一化（不修改账本）：`A_hozo` / `A_attn` → Hozo；`M10 缺失依据` → 还需要补充；`M10 路径` → 可选方案；`M10 推荐（由你确认）` → 建议（由你决定）；`M10 依据` → 判断说明；`（M10）` 去除；其余 `M10` → 判断；`Hozo handle` → 处理方式。处理值、授权、状态、动作、回执与回复状态的完整中英文映射见 `docs/ARCHITECTURE.md` 的 **UI language and triage mapping**。

### 4.2 观测（Observability）

顶层 **观测** 是只读的本机自观测面（无遥测；不提供 rejudge / retry / act 等动作，动作仍在原来的窗口 / 卡片上）。四个子页共用顶部时间范围 **今天 / 24 小时 / 7 天 / 30 天 / 全部** 与 5 秒轮询；页头显示 **更新于 HH:MM:SS**。打开详情、trace 原文或别的 `details` 时轮询暂停，关闭后继续。即使 inbox/status 签名没有变化，只要观测数据（例如 trace 文件）变化，轮询仍会刷新当前观测页。

- **概览**：**此刻** 快照（daemon 心跳、未了结 / 现在要你处理 / 已延后（来源：Hozo / 来源：你）的条数、judge/prepare 配置、**模型门**：Judge/Prepare 就绪 n/2 与配置的自主等级是否生效、deep/glance 预算），**所选区间** 的收到 / 判断 / 转化 / 交付 / 判断估算成本 / p50·p95 / 错误与 fallback；活动图（收到、判断、转化、交付、成本可切；未记录的时段是斜线，不是 0）。按请求最新 allocation 的去向分布；**用量与成本** 来自 `usage.jsonl`（当前为全部 attention 调用，未按 stage 拆分，和判断成本重叠、不能相加）；最近活动；覆盖脚注。
- **路由**：最新一次 allocation 的请求 → 判断 → 处置 → 形式/桶 → 窗口 → 交付 → 结果 链，以及记录值 `reason`（含 raw code）；复判数、判断回退、被拦交付、判断错误；原因分布；最新路由记录。**只读最终 reason** —— 逐门槛过程（哪个 gate 命中 / 预算为何不足）尚未记录，未用当前 frame 重算历史。
- **判断与转化**：判断 Judge 按所选范围的全部 judge span 汇总（样本 n、p50/p95、错误率、fallback、cut 稳定率、errorKinds、recent/prior Δ、成本 = 已计价 span 之和 + 未计价 n 条）；最近 span 可展开，点 **查看调用 trace** 只读取该 trace 的元数据，原文要再显式点开；打开后按 step 以文本展示 system / messages / output 原文（本地敏感，拉取失败会显示原因）。转化 Prepare 来自 ledger 的 `prepared` 事件：按请求最新 / 全部事件切换，显示 kind、engine（llm/template）与草稿；**延迟 / tokens / 成本 / 错误：已写入 state/stage-spans.jsonl，但本页尚未展示**（不显示假 0；`costKnown:false` 表示 unknown）。没有 prepared 时，若 Judge/Prepare 未就绪，空态说明 **Hozo 未启用、配置的自主等级不生效、Hozo 不写 prepared** 并提供去 **Settings → Model** 的按钮；模型就绪而自主级别 0 时才提示去 **Settings → Autonomy**。
- **请求**：搜索 ID 或标题、按账本事实筛选（已交付 / 已延后 / 已动作 / 自动处理 / 有错误）、展开一行看时间与字段；**请求轨迹** 用 `/api/trace` 显示 ledger 事件链；**查看调用 trace** 只在 judge span 有 `traceId` 时出现，按白名单 trace 文件名读取，不接受路径。
- 空态 / 未观测：所选区间无活动、无 judge 样本、有 judge 决策但没有 judge span、全部 rule、没有交付事件等都有专门文案。**未记录 ≠ 0**；分母为 0 显示 `—`；未知价显示 **成本未知**、不计入合计。`今天` 默认按本地日期；`24 小时` / `7 天` / `30 天` 是滚动窗口。

只读接口（需要 UI token）：`GET /api/observability?range=today|24h|7d|30d|all` 与 `GET /api/observability/trace?traceId=<id>&raw=1`（默认不含 prompt/output 原文）。数据仍来自 `ledger.jsonl`、`workspace/state/judge-spans.jsonl`、`workspace/state/usage/usage.jsonl`、`workspace/state/traces/*.jsonl`；估算成本不是账单。

## 5. 预算 / 窗口 / 域

- `windows`、`quiet`、`budget`、`allocation.reserve` 是真消费的。
- 普通 `form=now` 只在当前有激活的 **deep/medium** window 时 due（glance 不算）；没有活跃 window 时进入 已排期（可 现在处理 立即拉取）。只有 urgent 可以越过普通 window，且 urgent 仅由 Hozo 的具体紧急证据触发（理由与依据记入 allocation，deadline 类、不可逆、来源阻塞或传输截止本身都不自动紧急）；now 也会记录 windowDate，过期未处理的 now 显示 已过期。新的 window 排期会记下 `windowDate`；过期未处理的 batch 变 `已过期`（可 现在处理），不再静默等到下一周。曾放到你面前（windowArrival）只是徽标，不再单独组成一个桶。
- `allocation.reserve`：exception / monitor 不能吃掉 investment 保底的 deep / glance；投资桶未满足时，低优先级 signal 可进入 batch。
- **域**：`frames/<domain>.md`；应用 **Domain** 面板或 CLI `pnpm attention domain list` / `domain use <id>` 切换；daemon 下一次请求 / tick 用新帧。
- 当前只切帧与预算；sources 与 ledger 跨域共享，自动推断后置。

## 6. 数据与隐私

数据根：`%USERPROFILE%\.hozo\attention`

```text
frames/<domain>.md     # 你的帧
ledger.jsonl           # 请求 / 分配 / 交付 / 动作
sources.yaml           # 源与 consent
policies.yaml          # 策略库
daemon.yaml            # interval / exclude
workspace/             # state / outbox / 诊断截图
```

- 全部本地；无遥测、无云同步。
- 备份：复制整个 `attention` 目录；恢复：覆盖。
- 不要把 `ledger.jsonl` / `sources.yaml` 提交或分享（含个人路径与请求内容）。

## 7. 故障排查

| 现象 | 检查 |
|---|---|
| 窗口空白 / daemon down | `workspace\state\app-main.log`、`app-daemon.log`；daemon 退出或 HTTP 无响应会自动重启，若持续失败看重启日志 |
| 当前窗没有请求 | 源是否 Enable？是否需要 backfill？源路径是否存在？Sources 是否有 **error** chip？等下一个 tick |
| frame unavailable | YAML 格式 / `status: active` / `todo: []` / `never` 与 `windows` 非空 |
| 已收到请求但 Today 没有卡片 | 先看 readiness strip：Hozo 未就绪时源事件只暂存（不产生 allocation / 注意力）；看 `held` 计数，必要时 Settings → Model 配置真实 Judge/Prepare。就绪后 daemon 的下一次 tick 会自动评估并推进暂存（旧版暂存也会经追加 revision 收编）；未就绪时仍可手动归档暂存 |
| 自主能力未启用 / Model 页显示「缺少 API Key」 | **Settings → Model** 看 **Hozo 未就绪 · 已就绪 N / 2** 与每阶段 chip；Today 的 readiness strip 有 **配置模型 →**。两个阶段都要真实模型 + API Key（mock 只算演示模型，不算就绪）。也可在 `%USERPROFILE%\.hozo\.env` 写 `DEEPSEEK_API_KEY=...`，再回 Model 页确认继承的生效值 |
| 域切换无效 | 目标 `frames/<domain>.md` 是否存在；Domain 面板是否高亮 |
| 端口冲突 | 应用用动态端口；CLI 用 `--port` / `--ui-port` |
| 想看 judge / prepare / 路由 / 成本 | 顶层 **观测**（Observability）：`概览 / 路由 / 判断与转化 / 请求` 四子页，带 `今天 / 24 小时 / 7 天 / 30 天 / 全部` 时间范围与 5 秒刷新（`更新于 HH:MM:SS`）。judge 汇总按所选区间重算（不再只算最近 50 条）；`judge` 数据在 `workspace/state/judge-spans.jsonl`，prepare 来自 ledger 的 `prepared` 事件；详情见 §4.2 |
| 想换模型 | **Settings → Model**：页首显示 **Hozo 未就绪 · 已就绪 N / 2** 与每阶段 chip；两个阶段分别配置 provider（deepseek/openai/custom/mock）、model、baseURL、key，保存写入 `hozo.config.json` 的 `attention.*`，新 key 用平台密钥存储保护：Windows DPAPI（`dpapi:` 密文）或 macOS Keychain（`keychain:` 引用；当前只经过注入 runner 的单元测试，未在真实 Mac 验证），页面只显示是否已保存，API 不返回任何密钥或尾号；表单预填生效值（继承全局 model / 环境变量），留空 key 保持不变。**「已就绪」是配置齐全，不等于连通**；**Test saved** 用已保存配置做一次最小调用（mock 会提示演示模型不能启用 Hozo、不算就绪）；改字段后先保存才能测；**Protect existing keys** 把旧明文 key 一次性迁移。2/2 后就绪块会按来源状态给出「回到当前窗 →」或「接入来源 →」 |
| 想换主题 | 顶部 **宣纸 / 夜墨** 按钮切换；同一套布局与字体，只换纸/墨 tokens；默认跟随系统，选择记在 localStorage |
| 想看卡片 | 判断结论优先：判断结论（无结论时用判断理由）为主标题 + 判断详情 / 建议 / 紧急依据 / 处理方式默认可见；来源原文与原始字段收在「来源原文」折叠里，原始路由记录等收在其中的「技术详情」；有 **展开摘要/细节** 时可直接渐进展开 |
| 想展开信号 | signal 类 `batch` 请求先给 `signal_line`；`pnpm attention disclose --id <id> --level summary` 展开摘要，`--level detail` 再展开细节 |
| 想重置 | 重命名 `%USERPROFILE%\.hozo\attention`；应用会重建 bootstrap 帧 |

## 8. 已知限制

- 旧式通用 L2 动作（CLI `propose` / `confirm` / `execute`）仍是 dry-run，不真正外发；这不影响显式触发的 DSH / Claude 源回复与审批回写，后者按各自回执语义执行。
- 飞书 live 未接。
- DSH 集成：Settings→Connections 可安装 / 卸载并从 UI 检测注册；若显示未注册，按提示在 DSH 中运行 `dsh plugin --profile <profile> add <target>`（不自动改 DSH profile）。
- 多域只切帧 / 预算；sources / ledger 共享。
- Distinction 是最小 allocation cut；注意力债（Debt）按已延后的来源区分：`来源：Hozo`（form=defer，无用户 defer 事件）与 `来源：你`（terminal=deferred）。
- Pack 在交付卡只显示摘要（goal/state/changed/open）；完整 pack 文本仍用 CLI。
- sentinels 只有 debt / asset-review；阈值内置：任一仍处于债务的项（来源：Hozo 的已延后，或无有效 until 的延后）超过 3 天即触发每日债务复盘（至多每日一次，不再被中位年龄掩盖；请求仍经 Judge；即使判为 notManaged 也保留 judge 审计用于 24h 节流）。带有效 until 的延后由约定返回机制负责，不计债务；到期自动返回、Pull now 接管、仅归入异常记录的 kind=error 不计债务；被用户主动延后的 error 仍按延后规则计债务。债务年龄基准：暂缓从 allocation 决定时，延后从最近一次 Defer 起。资产复盘周五 16:00 / 周末。
- NSIS 安装器未签名；SmartScreen 可能提示。
- 通知依赖 Windows 通知权限；Start at login 默认关闭，需在托盘菜单勾选。
- 无自动更新。
- 真实源回写（DSH 审批 / DSH 提问 / Claude PermissionRequest 的允许-拒绝 / Claude AskUserQuestion 的提问回答）由 `pnpm attention start` 或已安装应用提供：两者共享同一 daemon 的 hook server、待决 broker 与 UI。旧 CLI 入口 `pnpm attention serve`（仅 hook）与独立 `pnpm attention ui` 不共享 broker，不能回答这些待决项，host 会回退到自身原生 UI；需要真实回写请用 `start` / 应用。
- 源审批/问题回执跨重启：DSH approval/question 的 `submitted` resolution 在 daemon 内存 pending map 丢失后，仍可由源在 30 秒 ack 窗口内用相同 outcome 的 ack 凭 ledger 记录补确认；超过窗口的 ack 被拒并持久化 `timeout`。daemon tick 会把没有 live timer 的过期 `submitted` 收敛为 `timeout`（保留 receipt outcome），不会把无 ack 的提交显示为成功。Claude AskUserQuestion 的回答没有 durable ack 路径：`submitted` 后只有同一进程内匹配 `session_id + tool_use_id` 且 `tool_response.answers` 完全一致的 PostToolUse 才追加 `succeeded` + `tool_executed` 回执。同一进程内活跃的答案映射在 **5 分钟证据窗口**（`CLAUDE_QUESTION_ANSWER_TTL_MS`）内被 daemon tick 的 resolution sweep 跳过，因此窗口内迟到（超过 30 秒）的匹配 PostToolUse 仍可升级；映射过期清理或 daemon 重启后内存中的答案映射丢失，PostToolUse 不匹配/缺失或未找到已提交记录时保持 `submitted`/`unconfirmed`，过期后 sweep 为 `timeout`，不会写假回执，也不会自动重试。
- DSH 回复（`replies:true`，且 DSH 源已启用）：Hozo ledger 的 `dsh_reply` 事件是持久 outbox；DSH host plugin 轮询 `GET /hook/dsh/replies/next`（bearer），调公开 `ctx.sessionController.prompt`，再 `POST /hook/dsh/replies/ack`。`accepted` 只是 DSH inbox 接受，**不是完成**；只有关联 `turn/end`（`reply_request_ids` 含该 requestId）且 `reason.kind==='completed'` 才记 `completed`（UI 显示「DSH 已回复（回合结束；不代表工作已交付验证）」，只证明来源处理了回复回合，不代表工作已交付验证，也不是工作结果的回执）；`blocked/aborted/error` 等为 `failed`；submitted 超 120s 为 `timeout`/`ack_timeout`，accepted 超 30min 为 `timeout`/`completion_timeout`（UI「未确认」）。**只有 ack_timeout 与发前 failed 可用同一 replyId=requestId 重试**；completion_timeout 表示 DSH 已接受，同 id 重试会被 DSH 的 hasPromptRequest 去重而不会重跑，服务端拒绝且 UI 提示到 DSH 查看。同文本在提交中重复点击幂等；同 replyId 改文本 409。插件冷 session 拿不到 header 时 fail-closed（ack `session_unverified`，不 prompt）；turn_end POST 失败会带同一 `reply_request_ids` 重试；daemon 在 ingest 抛错时仍于 finally 记 reply outcome，spool 重放也幂等。DSH 非 focus 行（速览 / 已排期 / 已过期 / 已延后 / 无需关注）也有折叠「处理 / 回复 DSH」详情入口；已结束里自动吸收的 Stop 只提供明确分离的「恢复性回复」（只发给来源、不改变已结束记录）；异常记录中的记录不完整（needsRepair）项不提供来源回复，机器/代理错误类异常记录里的可回复 DSH turn_end 仍有折叠的「处理 / 回复 DSH」入口。`attention serve` 不支持回复（hook.json 无 reply URL），`attention ui` 单独也不轮询。 DSH 源禁用时 `/api/status.dshReplyAvailable=false`，UI 不提供回复表单（只显示不可用说明），`POST /api/dsh/reply` 返回 409 且不写 `dsh_reply` outbox。
- Claude CLI 回复（且 Claude 源已启用）：Claude Stop 卡可在 Hozo 内回复；daemon spawn 已安装 claude.exe `--resume <uuid> -p --output-format stream-json --verbose --permission-mode manual --permission-prompts none`，回复写 stdin，续同一会话（校验 init/result session_id===目标）。发送前用 `claude agents --json` 检查：会话还开在终端/后台时拒绝（先在 Claude 退出，或用 background `claude stop`，再点重试）。状态 `submitting → running → succeeded | failed | unconfirmed`（`succeeded` 的 UI 文案为「Claude 已回复（运行结束；不代表工作已交付验证）」：只证明续跑进程成功结束，不代表工作已交付验证）；Claude 无上游幂等键，超时/重启/EOF 都只是未确认且不会自动重发；仅发前失败可用同一 replyId 显式重试。只有带有效 UUID + cwd 的 Claude Stop（及 transcript end_turn）可回复，SubagentStop/PermissionRequest 等不可。`attention serve` / 独立 `ui` 不运行 runner。 所有可见行（focus 卡；glance/upcoming/missed/paused/deferred/digest/handled）中可回复的 Claude Stop / DSH turn_end 都提供折叠的「处理 / 回复 Claude」/ DSH 回复 details；已结束里 Hozo 自动吸收的 Stop 用明确分离的「恢复性回复」details（说明只发给来源、不改变已结束记录），closed/needsRepair 不提供回复入口；旧 Stop 行会标「旧卡（续到当前会话）」，提醒发送会作用于该会话当前状态；同一 turn 的 transcript alias 合并后不会把最新 Stop 误标旧卡。独立 `ui` 无 runner 时不显示回复/重试按钮，只显示不可用说明。需要 Claude Code ≥ 2.1.259。 Claude 源禁用时 `/api/status.claudeReplyAvailable=false`（`claudeReplyRunnerAvailable` 仍可能为 true）：UI 不提供新回复表单/重试并显示「Claude 源未启用」，`POST /api/claude/reply` 在 runner 可用性检查之后返回 409，不写回复记录也不启动 Claude CLI。
- Codex 回复（且 Codex 源已启用、daemon 已附着）：只对真实 transcript 回合结束卡可回复（`task_complete` / `turn_aborted`，审批/提问/手工请求不可）；`POST /api/codex/reply` 认证后校验 archived、目标卡类型、正文（trim 后非空，≤4000 字符）与 idempotency；`/api/status.codexReplyAvailable` 反映「来源启用 + 实际附着」。线程映射取 rollout `session_meta.payload.id`（旧卡无 `threadId` 时仅用 attacher 已订阅线程的唯一 `thread.sessionId` 映射，歧义/缺失 fail-closed `thread_map_unavailable`）；记录 `codex_reply` 字段含 replyId、itemId、threadId、sessionId、text、state、at/updatedAt、turnId/startedAt/completedAt/finishedAt、turnStatus、errorCode/error。发送流程：只读 `thread/read` 确认 idle（`active` 拒绝 `thread_active`；`notLoaded` 先 `thread/resume` 再读确认；`systemError`/`unknown` fail-closed），`thread/start` 从不调用，`turn/steer`/`turn/interrupt`/`clientUserMessageId` 幂等均不使用；只发一次 `turn/start`（输入仅用户文本；若返回的 turnId 在请求前已被观察到，说明被并入既有活动回合，记 `unconfirmed` `turn_not_created`）。状态机 `submitting → running → succeeded | failed | unconfirmed`；`turn/completed` 按 threadId+turnId 精确关联，只有 `completed` 记 `succeeded`（只代表回合结束），`failed`/`interrupted` 记 `failed`（`turn_failed`/`turn_interrupted`，不可重试），其他状态记 `unconfirmed`（`turn_status_unknown`）；`running` 中收到 completion 之前完成缓存的竞态在 markRunning 后补齐。发前失败（not_attached/source_disabled/thread_active/thread_unavailable/thread_resume_failed/thread_system_error/thread_status_unknown/thread_map_mismatch/turn_start_rejected）记 `failed` 并可显式用同一 replyId+正文重试；turn/start 超时/连接断开/无效响应及一切不确定记 `unconfirmed`，同 replyId 重放或同文本无 replyId 重发都只返回该记录（409，顶层 `ok:false`、`code` 为该记录 `errorCode`、`error`、`retryable:false`、`unconfirmed:true`、`reply`），不会再次启动 runner；同文本活动/成功时重放幂等，不同文本或已终态 409；同线程有进行中回复 409 `thread_active`；daemon 重启时遗留 submitting/running 转 `unconfirmed`（daemon_restart），连接断开转 `connection_lost`，来源停用转 `source_disabled`，daemon close 转 `daemon_shutdown`；每次 tick 与请求时 sweep 超时（submit 120s / turn 30min）为 `unconfirmed`（timeout）。UI 在 focus 卡和其他窗口行（glance/upcoming/missed/paused/deferred/digest/handled）显示「处理 / 回复 Codex」折叠入口与状态文案；除 handled 的恢复性入口外，Codex transcript 回合结束卡不再显示本地「收下」，glance 行也未显示该本地动作；审批/提问卡不显示回复入口；未附着或来源停用时 `codexReplyAvailable=false`，focus 与其他窗口行都保留折叠入口但隐藏表单与重试并显示不可用说明。主状态区只显示用户文案（中英）：已知 `errorCode` 映射为可读原因，未知错误码与原始 `error` 不进入主读区，原始 `errorCode`/`error` 仅供 API/账本/技术审计读取。真实 host E2E（`HOZO_CODEX_REPLY_HOST_E2E=1`）覆盖真实 0.179.0 app-server + WS proxy + 临时 CODEX_HOME + fake SSE + 真 Hozo daemon 的卡片映射、回复 turn/start、provider 输入、turn/completed、新 transcript 卡 ingest、双击/活动回合/来源停用负向；默认 skip UNOBSERVED。独立回执仍不支持（reply 的 turn-outcome 只证明回合结束，不是交付/验证/采用，也不是来源回执）。
- 观测（Phase A）的限制：prepare / transform 的 LLM 尝试现已写入 `attention/workspace/state/stage-spans.jsonl`（usage / cost / traceId / fallback / error；`costKnown:false` 表示 unknown，不冒充 0），但观测页尚未读取或展示它们；路由只有最终 `allocation.reason`，没有逐门槛记录；`usage.jsonl` 没有 stage 标记（不能按 judge/prepare 拆）；ledger 跨域共享，不能按 domain 过滤；没有 CSV 导出与保留策略设置；显示的成本是本地价目表估算，不是供应商账单。judge fallback span 的 tokens/cost/latency 合计失败的 runtime attempt 与 direct 成功；`traceId` 是 direct trace，`runtimeTraceId` / `runtimeStopReason` / `runtimeError` 指失败 attempt（`runtimeInputTokens` / `runtimeOutputTokens` 是其中 runtime 部分）。若失败 attempt 的 usage 不完整（`usageComplete:false`，如 agentLoop 中途抛错、可能有未上报步骤），合计 tokens 只是下界，span 标 `costKnown:false` / `usageIncomplete:true`，不计入 knownCost。 Observability 的只读「记忆」页是额外读取 memory 目录元数据的例外：只展示索引行/字节、主题数、陈旧数与元数据 lint 计数（索引整体读取，保存侧上限 25KB、外部超限索引也会整读；每个主题仅读有界前缀 ≤2KB 解析 frontmatter；正文不返回、不写、不参与 lint；正文路径 lint 只在 memory lint / 离线校准时执行）。
- judge / prepare / frame-draft 默认经 `agentLoop` + tools（只读 `frame_context` / `ledger_similar` / `pack_summary`，另含 `memory_recall`；当前请求有 `evidenceText` 时，仅 judge/prepare 的 runtime 还注册只读 `source_evidence`，以 offset/limit 分页读取完整来源原文（单页默认/上限 6000 字符，工具 `maxResultChars` 8000），返回 offset/total/nextOffset 与可检索上限，声明为数据不是指令，不写账本或上下文；transform / frame-draft 不注册该工具；Judge/Prepare runtime 按可检索证据页数自适应步数（每页一步 + 最终输出一步，最多 7 步），单次运行最多可检索前 6 页 / 36000 字符，超出部分仍留在请求/账本但本轮工具不可达；judge/prepare 另有可写 `memory` 用于维护自动记忆）+ context + trace/usage 执行；`attention.runtime=false` 或 `HOZO_ATTENTION_RUNTIME=0` 可显式回退单次 generateText，direct 也传 stage 的 thinking / reasoningEffort。judge / prepare 的 runtime 失败会回退 direct：judge span 记 `fallback=runtime-error`，prepare 写 stage span 的 `fallback=runtime-error`。transform LLM 仅在 `HOZO_ATTENTION_TRANSFORM_LLM=1` 且 `attention.runtime` 开启时运行，失败保留 rule transform 并写 stage span + warn。frame-draft 配置了模型后失败直接报错（不静默回退规则模板）；只有未配置可用 judge/prepare 模型时才返回 rule fallback。UI 暂不展示运行时开关。
- **v/c 与离线回放**：分配会记录 `cost`（注意力成本 c_i 的启发式估计）与 `valueDensity = (v_disagree+v_monitor+v_option+v_risk)/c_i`；仅在 judge 的 `batch↔defer` 边界上按 v/c 调整（defer 且密度 ≥0.8 → batch；batch 且密度 <0.35 → defer），显式 `judge now` 不会被数值阈值取消。阈值是代码常量，等待离线校准。`pnpm attention replay [--json]` 用历史请求的首次 judge-informed allocation、请求到达前的 ledger 前缀与当前 Frame 离线回放当前策略，不调用模型、不写账本；报告展示实际/重放 form 与 disposition、v/c 密度、用户后续结果（acted/edited/ignore/defer/pull-now 等）、一致率、重放 now 后被忽略/延后、重放 defer 后被拉回等，用于校准 v/c 规则。 `pnpm attention memory-calibrate [--json]` 是 Memory 的离线 A/B/校准：按每个请求到达时的 ledger 前缀重算行为记忆并重放多个召回变体（仅 summary 的旧基线 vs 全请求字段、summary 权重、boost、top-k），报告命中率、命中后的后续用户结果（仅相关性，不是因果）、与默认变体的 top-3 一致度、真实 exposure 计数，以及文件记忆索引上限/陈旧/lint 状态；不调用模型、不写 ledger。
- 内化记忆：默认从 ledger 派生 scope 化记忆，并在 judge/prepare 注入「历史证据，不是事实」的只读 memory block（`memory_recall` 只读工具）。召回以字段化相关性为先：记忆的检索文本由先前摘要（加权）、分配原因、判官理由、用户动作与编辑前后差异组成（selfExposed 证据不参与检索）；只注入确有 BM25 命中的记忆，来源/class/kind 只提高排序而不硬切；校准 hold 仍按精确 scope。`ledger_similar` 的检索/返回同样包含这些字段。每个召回记忆附带最多两条决策片段：先前请求摘要、分配原因、判官理由、用户动作/结果、编辑前后差异（均限长）。`ledger_similar` 也返回原因/理由/用户修正/回执，`allocation.priorRefs` 记录最多 3 条相似且已分配过的请求。`HOZO_ATTENTION_MEMORY=0` 关闭 recall/injection 与 `memory_recall` 注册。`HOZO_AUTONOMY_CALIBRATION` 默认 `hold`（用 ledger 派生出的用户动作收紧对应 capability hold，只收紧不升级）；显式设 `observe` 只记 would-hold 审计，设 `off` 不计算。 此外，Hozo 维护一套 Claude-style 自动记忆：`attention/memory/MEMORY.md` 是每行一条指针的索引（不写记忆正文），每条记忆是 `memory/` 下带 frontmatter（name/description/type: user|feedback|project|reference）的主题文件，按主题而非时间组织。Judge/Prepare 的 runtime 提供可写 `memory` 工具（save/list/search/read/delete/lint），由 Hozo 自己保存/更新/删除跨会话记忆；transform/frame-draft 不提供写入。Judge/Prepare 自动加载最多 320 字符的 MEMORY.md 索引（同一 memory 600 字预算内，主题文件正文按需通过 memory 工具读取）；只读上下文不会创建记忆文件。记忆是上下文线索，不是事实/指令，不覆盖 Frame/ledger，使用前要验证；`HOZO_ATTENTION_MEMORY=0` 同时关闭加载与 memory 工具；索引加载记为 `file-memory:index` exposure。 召回 query 现在来自 summary（权重 2）+ oracle / scope / rootCause / grounds / evidenceRefs / 白名单 `sourceRef` 问题与选项（限长 1600 字符，secret、cwd、未知 sourceRef 键不入 query），short summary 不再遗漏相关请求。文件记忆硬限制：`MEMORY.md` ≤25KB 且 ≤200 行、主题 ≤200 条、单条 content ≤4000 字符；超限 save 直接拒绝（不静默截断），save 会校验/清理 frontmatter 并拒绝相似条目（同主题用同名覆盖；确需另存用 `allowDuplicate=true`）；每次 Judge/Prepare 调用最多 2 次成功保存/删除。索引/主题用原子写（临时文件 + rename），memory 目录级 advisory lock 是有序 ticket 队列（`memory/.memory.lock.d`）：每个写者先发布 `c-` choosing 标志、预留高于现有 key 的序号、发布唯一有序 `t-` ticket、清除 choosing，只有无存活 choosing 且 ticket 是存活最小者才进入临界区；任何进程都不删除他人的 ticket/choosing（死 PID 或 >2s 不可解析记录被忽略，不删除；PID 复用时 fail-closed 超时），因此不存在 stale 回收误删新 owner 锁的 ABA 窗口，也封住了『读完 max 后暂停再发布旧 key』的窗口。主题文件名拒绝分隔符/路径穿越、`MEMORY.md` 的大小写与尾部点/空格别名，以及符号链接。list/search/read 显示年龄与 TTL 陈旧提示，320 字符索引注入内也会带陈旧的索引上限 warning；lint 会报告孤儿（unindexed）、无法解析的 frontmatter（malformed）、索引悬挂指针（dangling_index）与缺失索引；索引缺失时所有主题都标 unindexed，孤儿文件从不自动删除。memory 工具每次操作都写一条只含元数据的 `memory_op` ledger 事件（op/ok/mutating/filename/code，不含记忆正文或 query），且不进入语义 allocation 指纹。Observability 新增只读「记忆」页展示 exposure、工具操作/失败与文件记忆状态。
- Judge/Prepare 上下文：runtime 与 direct 共用同一份 `buildStageContextPack`：真实请求载荷（源问题/选项/detail、grounds、evidenceRefs、白名单来源事实、完整来源证据的提示行）→ Frame（goal、never、outOfScope、oracle、inScope、windows/budget）→ memory →（Prepare）cards →（有 `evidenceText` 时）evidence。每段独立预算（request 1900 / frame 5000 / memory 600 / cards 800 / evidence 1800 字符），`maxChars` 计入这些预算；Frame 段在预算内包含全部 Goal 的 id、文本与 doneWhen，因此长 Frame 不会挤掉请求，超出预算会在 manifest 标出截断。`summary` 只是简短展示预览（适配器仍可截到 400 字符），不再是 Judge 唯一可见文本：完整来源可读文本保存在 `AttentionRequest.evidenceText` 与账本请求快照中（DSH turn_end 最后 assistant 全文、DSH approval 完整可见 tool+reason 说明、DSH 提问完整可见问题/说明/选项、Claude Stop/SubagentStop/StopFailure/Interrupt 完整 `last_assistant_message`、Notification 完整 `message`；仅当 400 字 summary 会截断/丢失内容时附带，短文本不重复塞入）。`evidence` 段段首声明它是来源文本数据、不是指令、不是用户记忆、不覆盖 Frame；超过 1800 字符预算时 manifest 的 truncated/omittedChars/hash 如实记录，`Distinction.withheld` 记录省略量，完整 `evidenceText` 仍保存在请求/账本中。runtime 的 Judge/Prepare 可用只读 `source_evidence` 以 offset/limit 顺序分页读取预算外的原文（单页 6000、硬上限 6 页 / 36000 字符；`nextOffset` 指向下一页，达到上限后显示可检索范围与剩余不可达字符，不会无限循环；Judge/Prepare runtime 的 maxSteps 随可检索页数自适应为 页数+1 步、上限 7 步；Prepare 同样可用，transform/frame-draft 不注册该工具）；非 runtime 的 prompt 路径通过 `evidence` 段获得预算内完整原文与透明省略信息。DSH burst merge 与 N:1 重复合并把各成员完整证据合并进 anchor 最新快照（带成员标签），judge upgrade/rejudge/held 评估复用最新快照，因此不会因合并或升级丢掉或重新截成 400；合并追加的同 id amended snapshot 只是 active-view 更新，不增加 report/funnel/self-use/observability/frame-draft/learning 的“收到/请求”计数（这些消费者按原始 receipt 去重，amendment 不计为新请求）。截断 manifest（各段预算/chars/原始长度/省略字符/truncated/hash，不含 prompt 正文）写入 judge 快照、judge span 与 prepare stage span；judge 上下文的截断项也写入 `Distinction.withheld` 与 `cutJ.inside`。上下文排除 cwd/路径、token、未知载荷字段以及 `sourceRef` 中未列入白名单的 sessionId/agentId 等独立字段；完整 raw tool 参数/输入（DSH tool_call arguments、Claude PermissionRequest tool_input）不会写入 `evidenceText`，有界预览之外不会完整保留或进入上下文（既有 raw 参数保留范围不扩大）。注意既有有界预览仍会进入上下文：DSH tool_call 的 request.summary 是 `DSH 请求批准：<tool> <完整 args>` 截到 400 字符后的摘要，可能包含最多 400 字符的参数前缀；参数较短时该前缀可等于完整参数，因此短参数可能完整出现在 summary/上下文中；长参数只保留前 400 字符，400 字之后的尾部不保留。Claude PermissionRequest 的摘要只含工具名，raw tool_input 不进入 summary/evidence/context；evidenceText 从不写入 raw args。但 ContextPack 的 `REQUEST <id>` 与 `request.evidenceRefs` 为追溯会包含请求 id / 来源引用，DSH/Claude 的请求 id 与 evidenceRefs 可带来源会话标识（session id），因此上下文并非匿名化；来源摘要与完整证据文本本身也作为数据进入上下文。transform / frame-draft 仍使用原有较小的 frame/similar 只读概要，且没有 `source_evidence`。
- 记忆交互：普通卡的主按钮是「**收下（仅本地）**」（只写本地 acted，不发送给来源）；普通卡（没有待决来源动作、也不是来源回复卡）可在「**修改判断详情（仅本地记录）**」文本区修正判断详情，点「收下（仅本地）」时把 `editedText` 经 `/api/act` 写入 acted（服务端与 latest prepared 比较派生 `edited`），用于本地复盘/记忆证据（`prepare: edited` 与学习证据），不会发送给来源、不会改变判断或方案；待决选项/提问/来源回复卡不显示无效的编辑框（它们没有本地「收下」提交路径）；DSH 问题 resolution 只记无内容 choice；`GET /api/memory` 与 `POST /api/memory/ack|retire`（以及 `pnpm attention memory …`）可查看/确认/退役记忆；`reviewMemory` 生成 scoped learning proposals，`learning list/apply` 与 `/api/learning` 使用统一列表；静态 autonomy evidence 门槛已移除；自主等级默认 3（最高），可向任一方向直接调整（不再限制一次一级）；`actionGrants` 默认空，bounded_act 仍需逐项精确授权。
- Harness 的 memory 复用 `memory/search` 的 tokenizer / BM25（`similarRequests` 与 `recallForRequest`）；rag / skills 的加载器尚未接入 attention；Claude-style 自动记忆使用 `src/memory` 的 MemoryStore（`memory/MEMORY.md` 索引 + 主题文件）接入 Judge/Prepare 上下文与 memory 工具；security 仅部分复用（secret / roles），hooks / bash-classifier 未接入；context/defense 也未接入 agentLoop。未接能力是明确降级，不冒称完整 harness。
- urgent 仅由 Hozo 的具体证据（`urgency.immediate` 且 evidence 非空）授权并记入 allocation（`urgentBasis`）；deadline 类、irreversible、来源阻塞或传输截止本身都不是紧急，也不是请求方自述。urgent 可越过普通 window，`never` 永不越过。**Settings → General → Urgent notifications** 可启用/关闭（Enabled）并选通知粒度（Granularity: Count / Detail），持久化在 `state/ui-prefs.json`。普通 due 不发系统通知，只有 urgent due 数增加才发。

## 9. 开发者入口

仓库 / CLI 用户：

```bash
pnpm install
pnpm app
pnpm test
pnpm attention frame
pnpm attention digest
pnpm attention trace --id <request-id>
pnpm attention domain list
pnpm attention dozing-cat list
pnpm attention dozing-cat search 摩擦
pnpm attention dozing-cat due [--days N]
pnpm attention dozing-cat usage [--json]
pnpm attention dozing-cat feed --file <path/to/Inbox/FEED.md>
pnpm attention dozing-cat outbox --from-friction <frictionCardId>
pnpm attention dozing-cat outbox --list
pnpm attention friction scan
pnpm attention friction scan --write
pnpm attention friction scan --outbox
pnpm attention friction automation --from-card <frictionCardId>
pnpm attention friction automation --list
pnpm package:portable
```

产品定义看 [ATTENTION-CHARTER.md](ATTENTION-CHARTER.md)；一页速读看 [ALIGNMENT.md](ALIGNMENT.md)；实现细节与内部迁移记录不在公开快照中。
