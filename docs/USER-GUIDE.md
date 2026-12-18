# Hozo 用户指南

> 本指南取代 README 里的用户操作细节；README 保留开发与文档入口。理念速读见 [ALIGNMENT.md](ALIGNMENT.md)，完整产品模型见 [ATTENTION-CHARTER.md](ATTENTION-CHARTER.md)。
>
> 适用于 **1.1.0 便携版（Windows x64）**。  
> Hozo 是注意力管理产品：外部世界负责申请注意力请求，Hozo 负责在注意力预算下最大化人类注意力的价值。
> 数据本地，无遥测。

## 0. 10 分钟上手

1. 解压 `Hozo-1.1.0-portable-win-x64.zip`。
2. 双击 `Hozo.exe`。若从带有 `ELECTRON_RUN_AS_NODE` 的终端启动，用 `Hozo.cmd`。
3. 首屏 **先立一个 Frame**：只显示这一件事——填目标、完成判据、永不打扰的类别，点 **Save frame**；保存后完整界面才展开。
4. **Settings → Model** 配置 **Judge** 和 **Prepare** 两个阶段（缺一不可）：默认已预填 deepseek → deepseek-flash，粘贴 API Key → **保存判断** → **保存预备**，到 2/2 就绪。只配一个阶段、使用 mock、或缺少 API Key 都算未就绪——**未就绪时 A_attn 全部关闭，所有请求直接交给你**。也可以只在 `%USERPROFILE%\.hozo\.env` 写 `DEEPSEEK_API_KEY=...`（或全局 `model` 配置）；Model 页会显示继承的生效值，留空 key 保持不变。
5. Sources 面板点 **Enable** 接入 Claude / Codex；AgentOS 用 **Add source**。
6. 等下一次 daemon tick（默认 30 秒）；Delivery Brief 出现请求后 按 source 动作按钮处理，或 Defer / Trace。

> Today 的 Delivery Brief 顶部常驻一条 readiness strip：未就绪时显示 **已就绪 0 / 2**、每阶段状态和 **配置模型 →**；就绪后缩成安静一行，并在没有可用来源时提示 **接入来源 →**。**「已就绪」只表示两个阶段都配置了真实模型 + API Key（配置门），不代表连通**——连通性用 Model 页的 **Test saved** 确认；mock 的 Test 会「通过」但会明确标记为演示模型、**不能启用 A_attn**。

## 1. 安装 / 卸载 / 更新

- **NSIS 安装器**：运行 `Hozo-1.1.0-setup.exe`；可选安装目录；静默 `/S`。安装器未签名，Windows 可能提示未知发布者。
- **便携**：解压即用；程序目录与数据目录分离。
- **安装脚本**：右键 `Install-Hozo.ps1` → 使用 PowerShell 运行；复制到 `%LOCALAPPDATA%\Hozo` 并创建桌面快捷方式。可自定义：`Install-Hozo.ps1 -Destination D:\Apps\Hozo -NoShortcut`。
- **卸载（是否删除历史数据）**：默认保留 `%USERPROFILE%\.hozo`（帧、历史 ledger、源设置与 `.env` 里的 API key）；只有明确勾选或传参才会删除，且不可恢复。
  - NSIS：交互卸载用**选项页 checkbox**「Also delete Hozo history data」选择；默认不勾选 = 保留，勾选 = 卸载时删除整个 `%USERPROFILE%\.hozo`（不使用阻塞弹窗）。静默 `/S` 不弹窗、保留数据，结果追加到 `%TEMP%\Hozo-uninstall.log`；确需静默删除时显式 `/S /DELETE_DATA`。
  - 便携：`Uninstall-Hozo.ps1` 不弹窗、不阻塞、不读标准输入；默认保留并打印数据目录（`-NoPrompt` 仅为兼容旧调用保留）。删除必须显式 `-DeleteData`。
  - 保留的数据可稍后手动删除 `%USERPROFILE%\.hozo`。
- **更新**：解压新 ZIP 覆盖程序目录；数据目录不动。
- **后台**：关闭窗口 = 留在系统托盘，不退出；托盘菜单有 Open Hozo / Start at login / Quit。daemon 异常退出会自动重启（2s 起，指数退避）；HTTP 连续 3 次无响应（约 45s）也会强制重启。`app-main.log` 记录 `daemon exited` / `daemon force restart` / `daemon restarted`。
- Windows x64；没有自动更新。

## 2. 帧：你的注意力边界

首跑向导问四件事：**目标**、**完成判据**、**永不打扰的类别（never）**、**排除范围（outOfScope）**。其余窗口 / 预算用默认值。表单里的 **Draft with Hozo / 让 Hozo 起草** 会基于当前 Frame + 最近请求样本生成这四项草案并显示依据/问题；配置了模型时走模型，否则用样本 fallback。草案只预填，必须你点 Save 确认才写帧。

帧文件在 `%USERPROFILE%\.hozo\attention\frames\<domain>.md`。YAML 块是唯一权威；文件头部的“实现状态”注明了哪些字段真的被消费、哪些只是声明。

- 一个文件一个域；默认 `domain: work`。
- 首跑后应用仍显示 **Frame** 面板，可直接改 goal / doneWhen / never / outOfScope；另有默认折叠的 **高级契约 (JSON)** 字段可改 windows / budget / priorityRules / quiet / allocation（reserve / borrow）（默认值由当前 Frame 带入，保存前校验）。Hozo Draft 的 LLM prompt 也包含这些字段。另一些 YAML 扩展字段仍可直接编辑文件。
- 删除文件会让应用重建一个 bootstrap 帧（会丢当前内容）。
- 帧必须 `status: active`、`todo: []`、`never` 与 `windows` 非空。
- 新首装帧默认 `autonomy.level: 3`（最高）并带默认 `policies`；`actionGrants` 默认空，所以 bounded_act 仍需逐项授权。未声明 autonomy 的旧帧也按默认 3 生效。可随时用 **Settings → Autonomy** 或 `/api/autonomy` 向任一方向直接调级（无逐级限制）；默认校准 hold 会按你的真实动作收紧相关能力。
- **A_attn 模型门：未同时配置可用的真实 Judge 与 Prepare LLM 时，不提供任何 A_attn 能力。** mock / 未配置 / 缺 key（任一阶段）都算未就绪：effective autonomy=0，`prepare_context`、`self_heal`、`reject_pseudo`、`low_risk_decide`、`bounded_act` 全部关闭；不自动吸收/自愈/打回/代决/代行，也不应用确定性窗口/优先级/needs-merge/escape 约束。请求一律 `accept` / `now` / `surfaced` 交你判断（reason `A_attn unavailable: judge/prepare not configured`，无 autonomy 审计），并且**绕过交付窗口/静默/优先级/预算**：即使 `windows=[]` 或当前在窗口外，也直接进入 **当前窗 · 现在（focus）**，不再落到等窗口/错过窗口；未就绪时手工 `prepare`/`disclose`、`/api/disclose`、CLI `judge` 与启动 repair 也拒绝或跳过。`/api/autonomy` 与 `/api/status` 的 `modelReadiness { judge, prepare, ready }` 暴露各阶段状态，Settings → Autonomy 显示「A_attn 未启用」原因且所有能力/逐项动作授权为未生效（仍可撤销授权/调配置等级）。

## 3. 源：请求从哪来

内置源（首次运行默认关闭）：

| 源 | 读取 | 接入方式 |
|---|---|---|
| Claude | `~/.claude/projects` transcript | Sources → Enable |
| Codex | `~/.codex/sessions` | Sources → Enable |

自定义源（AgentOS 等）：Sources → **Add source**：

| 字段 | 说明 |
|---|---|
| id | 小写 id，如 `agentos` |
| path | JSON 数组 / JSONL 文件 |
| adapter | `json_array` 或 `jsonl` |
| key | 条目唯一键，如 `dispatchId` |
| summary / status | 字段映射 |
| backfill | 勾选 = 首次拉取读入已有条目；之后只读新条目（不会每 tick 重放） |

源添加后不需要重启；daemon 下一次 tick 重新读取 `sources.yaml`。源状态记录在 `workspace/state/sources-status.json`（last pull / count / error）；读取失败时 Sources 会显示红色 **error** chip，详情看 `app-daemon.log`。

源可以 **Disable**；自定义源可以 **Remove**。内置 codex / claude 只能 Disable，不能 Remove（删掉也会被默认配置补回）。

- **AgentOS 目前只读**：harness-os 没有公开的决策回写接口。interrupted 调度仍会显示，但只有「AgentOS 决策通道不可用」提示（指引去 AgentOS 原飞书卡片 / 话题自行处理），Hozo 不提供恢复 / 终止按钮，也不会向 AgentOS 写入决定；旧的 `HOZO_AGENTOS_ATTENTION_*` 环境变量不再需要也不再生效。

- **DSH**：**Settings → Connections → DSH** 面板的 **Connect DSH** 把插件装到 `~/.dsh/plugins/dsh-hozo-attention`；面板检测 DSH profile 注册，显示 `installed · registered` / `registered: desktop`。未注册时会显示/复制命令（如 `dsh plugin --profile desktop add <target>`），在 DSH 中运行一次。**Settings → Sources** 里只有 DSH 的 enable / disable 开关。
- **飞书**：live 未接（只有 normalizer / fixture）。

## 3.5 7 天自用验收

- 在 **Self-use** 面板点 **Start self-use**（或 CLI `pnpm attention selfuse start`）开始计时；重复点击不会重置。
- 验收目标：连续 7 天、≥20 条请求、≥3 次 act；0 崩溃 / 0 手改数据 / 0 改代码需人另行记录，tracker 不自动判断。
- 状态：面板显示 `day N/7 · requests X/20 · acts Y/3`；CLI `pnpm attention selfuse status`。
- 复盘：**Report** 下载 7 天摘要；帧配置修改允许。

## 4. 日常使用

**Delivery Brief** 显示：frame / 下一个窗口 / review due、received、现在要你处理（dueNow）、未了结（open）、Hozo 已办（handled）、deep/glance 预算条、surfaced · unacted · reentry、model / key。源刚拉取完或想看最新状态时，去 **Settings → General → Tools** 点 **刷新**。

界面按 **当前窗 / 窗口外 / 观测 / Settings** 分区。**当前窗**只放需要人作注意力处理的事项；**窗口外**放 Hozo 自主推进/吸收/排期/延后的记录。注意：这两个是**页面名**，不是 Frame.windows 的“时间窗口”；window 仍指你定义的注意力排期窗口。Frame/源/模型配置在 Settings；主题/刷新/下载诊断/下载报告也移到 Settings → General → Tools。

**当前窗** 显示 Delivery Brief、**接下来**（当前窗口 deep due 的前 3 条卡）、**Glance**（当前窗口 glance/batch due，专用轻量行）和 Recent。当前窗 顶部的 **nowSearch** 搜索框可按标题或 ID 搜任意未处理项并 **Pull now**（同一用户 Now 权）。

**窗口外** 页按用户的问题分组：**还在等你**（**等窗口**、**错过窗口**、**Hozo 暂缓**、**你延后的**）与 **不用你处理**（**只读摘要**、**Hozo 已办**、**已结束**）；记录不完整时另列 **待检查**。等窗口 / 错过窗口 / 只读摘要可 **Pull now / 现在处理**；Hozo 暂缓 / 你延后的可 **Resurface / 重新浮现**；Hozo 已办、已结束、待检查是只读记录。Pull now 会生成 human revision（原记录保留）；已拉取的项有 **Undo pull / 撤销拉取**。**Hozo 暂缓**是 Hozo 按静默时段、优先级等先压后（没有窗口承诺，不会自动回来）；只有用户点过 Defer 的才是 **你延后的**。

**Inbox 卡片**：

- **主读**：有 prepared 时，卡标题就是 prepared 结论（如「低 re-entry cost」），其余 prepared 正文直接显示在卡内（不再折叠）；卡头 meta 是来源 / 类型 / 优先级 / 处置 / 形式 / 可见性与可读原因，判断理由（judge rationale）与 cut / 上一次处理 / Pack / transform 是次级信息。
- 卡片可能显示 **【Pack】** 目标状态摘要（goal / state / changed / open）、**【再入】** 上一次 defer/resurface 指针，以及 **【cut】** 本次切分的关键项（class / 处置 / 形式 / bucket / withheld）；完整 pack 文本仍在 CLI。
- **待处理动作**：有真实待决（DSH 审批 / 提问、Claude 权限）时，选项按钮 / 提问表单在卡片最前，仍是源回写；没有待决来源动作的普通卡只有「**收下（仅本地）**」——只写本地 acted，不发送给来源。 **DSH `turn_end` 卡**不是普通卡：不显示本地「收下」，而是「**处理 / 回复 DSH**」文本框 + 显式按钮；状态依次为 `submitted` → `DSH 已接受（等待）` → `DSH 已回复（completed）`，失败显示 `failed` 原因；超时显示「未确认」并区分：`ack_timeout`（DSH 未确认收到，可用同一 requestId 重试）与 `completion_timeout`（DSH 已接受但 30 分钟无完成回执，提示到 DSH 查看，**不允许**同 id 重试）。glance、等窗口、错过、Hozo 暂缓、你延后的、只读摘要里的 DSH turn_end 行内也有折叠的「处理 / 回复 DSH」入口。需在 `~/.dsh/hozo-attention.json` 设 `"replies": true` 并重载 DSH 插件。
- **Defer**：任何 due 的 now/batch 项都可延后 → 进入「你延后的」（不会消失）；Resurface 后回到「当前窗」页的当前窗口。
- **Trace**：看该请求的 received → judge → allocation → distinction → surfaced → delivery / action。
- 空闲时 5 秒轮询只原地刷新「更新于 HH:MM:SS」；数据没变不重建 DOM、不重跑整页翻译。手动刷新、动作、切换列表展开、切换视图仍会重绘。语言选择（中文 / English）在轮询后保持。

**来源原文/路由依据**：每张卡 / 每一行的详情折叠里保留来源原文（request.summary，含原始 JSON）、六行桥（路由依据）以及原始字段 JSON（source sourceId receivedAt class priority kind deadline irreversible provenance evidenceRefs rootCause scope oracle grounds）。

**六行桥第 5 行怎么读**：标签是 **【落账】** ——它是 ledger 里已记录的 allocation，不是对未来的“默认”承诺。字段含义：

- `处置=disposition`：hozo 对请求做了什么（accept / reject / return / absorb）。
- `放行=release`：给请求方的信号（self_heal / wait / n/a），**不是授权能力**；outcome 被 `low_risk_decide` 自动吸收时 `release=n/a`（没有信号，只是记账）；旧版记录里残留的 `release=self_heal` 会显示为 `n/a（旧记录字段 self_heal，非授权能力）`。
- `投放=` 由 `visibility` 派生：`visibility=absorbed` 时显示 `不投放（已吸收）`（记录里的 `form=defer` 不再当作投放文案）；`visibility=surfaced/listed` 时才按 form 显示 now/batch/defer。
- `visibility=`：实际可见面（surfaced / listed / absorbed）；`【性质/权限】` 里的 `autonomy.capability`（如 `low_risk_decide`）才是本次处置依据的授权能力。
- **来源 class 只是弱先验，只有已配置的 LLM judge 能做语义分类；不存在确定性短语分类器/覆盖。** 仅在 Judge+Prepare 都就绪（见上条模型门）且 judge 返回 `outcome` 时，outcome 才可经 `low_risk_decide` 自动吸收；DSH burst 合并后会拿最新文本再判一次。模型门就绪但 judge 未运行/调用失败/只有无模型的 rule judge 时，outcome 也不会自动吸收，而是 `accept` 交你判断（`form=now`，理由 `outcome unjudged: present for human`）；模型未就绪时更早按 `A_attn unavailable: judge/prepare not configured` 交人。

**强调色**：Settings → General → 强调色，可选 **蓝（默认）/ 青 / 紫**，与背景/边框/按钮整套配色一起切换。

**诊断**（Settings → General → Tools）：导出 `hozo-diagnostics.txt`，含版本、路径、指标、源配置、日志尾部；用户目录以 `~` 脱敏。

**报告**（Settings → General → Tools）：下载 7 天摘要 `hozo-report-7d.txt`，含 received / delivered / deferred / surfaced、source、bucket、逐日、Hozo 暂缓 + 你延后的（报告 debt 字段，与窗口外分类器同源）与 frame review；用于 7 天自用复盘。

关闭窗口后 hozo 仍在托盘运行；窗口隐藏时，只有 **urgent due 数**增加才会尝试发 Windows 通知（需系统允许）。托盘菜单可勾选 **Start at login**。

## 4.1 一张「操作 / 分组」对照表（对应 Charter）

### 分组（都由同一个注意力状态派生）

| 分组 | 派生条件（实现） | 它是什么 | Charter 对应 |
|---|---|---|---|
| **当前窗 · 重点（接下来）** | accept + ds.due 且非 glance（now / urgent / resurfaced）；pulledNow 仅在它晚于最后一次 defer 时覆盖 deferred | 现在需要你注意力处理的卡（最多 3 张） | §11.2 level 0 present；§3.5 六行桥 |
| **当前窗 · 速览** | accept + due + glance（batch） | 当前窗口的轻量速览 | §3.5 batch/glance |
| **等窗口** | accept；无 closed terminal；ds.kind=scheduled（未到窗口） | Hozo 已接受，到窗口时会自己出现；可 Pull now。没有具体窗口时不假装已排期。 | §12.3 用户 Now 权、window |
| **错过窗口** | accept；无 closed terminal；ds.kind=missed，或曾展示过（delivered/surfaced）且窗口已不再 due | 窗口已过仍未处理；曾否到达只是徽标，不另分组。可 Pull now。 | window / delivery 证据 |
| **Hozo 暂缓** | accept；无 closed terminal；terminal≠deferred；ds.kind=deferred（form=defer 且没有用户 defer 事件） | Hozo 按静默时段 / 低于优先级门槛 / 额度等先压后；没有窗口承诺，不会自动回来。可 Resurface。 | §3 延迟 / resurface |
| **你延后的** | accept；terminal=deferred，且最后一次 defer 之后没有更晚的 pulledNow / resurface | 你主动延后；可 Resurface。晚于 Pull now 的 Defer 仍会回到这里（按 ledger 顺序）。 | §3 resurface |
| **只读摘要** | 非 accept + visibility=listed | 知道就好，不占当前窗；**不是“已排除/已完结”**；可 Pull now。 | 交付面关系 |
| **Hozo 已办** | 非 accept + visibility=absorbed + 授权或 Frame.never 硬边界；或 a_attn resolution succeeded + authorization.allowed | Hozo 已吸收 / 打回 / 拒绝 / 代决 / 代行的只读记录与回执。 | absorb+absorbed → 处理记录 |
| **已结束** | terminal ignored / resolved / delivered，或旧的无授权 absorb+absorbed | 已忽略 / 你已处理 / 历史记录；只读。 | terminal state |
| **待检查** | 缺 allocation / request / cut、未知枚举、非法 windowDate、非 accept surfaced 等 | 不猜归哪类，也不自动动作；通常是诊断问题。 | 完整性门 |

**Pull now 与 Defer 的顺序：** 同一条请求按 ledger 顺序判最后一次意图——先 Defer 后 Pull now → 当前窗；先 Pull now 后 Defer → 「你延后的」。Defer 之后再 Defer 仍是幂等，不会重复记账。

**开发者 API 注记：** `/api/inbox` 的旧数组字段仍保留以兼容旧客户端，但现在跟随新分类器：`items` = 当前窗 due（focus/glance），`scheduled` = 尚未 due（upcoming / missed），`listed` = digest，`autoHandled` = handled；新客户端请使用 `surface.groups` 与 `surface.counts`。

### “接下来 / 速览”上的按钮实际上是做什么的

| 操作 | 实际行为 | 写到 ledger | Charter 对应 |
|---|---|---|---|
| **Defer / 延后** | 写 defer 事件 → 进入「你延后的」；之后可 Resurface。 | `defer` | 延迟/债 |
| **Trace / 追踪** | 只读查看事件链（received→judge→allocation→distinction→surfaced→delivery/action），不改状态。 | 无 | trace / cut |
| **Regret / 遗憾（已退役）** | 不再让你填 regret 枚举。实际动作（pull-now、显式 unpull、defer、edit）由 `GET /api/learning` 推断为 regret 候选并归因；确认候选后可建立 optimization baseline 并 verify delta。 | 推断候选只读；确认后的优化记录 | §3.3 后悔标签归因（cut_I/J/H/window/form） |
| **Pull now / 现在处理** | 对 等窗口 / 错过窗口 / 只读摘要 等任意未处理请求，生成新 human allocation revision + `pulledNow`，立刻拉到现在（原记录保留）。 | `allocation`（revision+1）+ `distinction` | 用户 Now 权 |
| **Undo pull / 撤销拉取** | 追加一个 human revision 恢复拉取前状态。 | `allocation` + `distinction` | Now 权可撤销 |
| **Resurface / 重新浮现** | 将 Hozo 暂缓 / 你延后的 / 已延后项重新打开，回到可处理面。 | `resurface` | resurface |
| **来源原文/路由依据** | 展开该请求的来源原文 + 六行桥 + source / sourceId / receivedAt / class / priority / deadline / evidenceRefs / grounds 等原字段；不改变状态。 | 无 | source 覆盖 / 可追溯 |

**常见的混淆：** 「只读摘要」不是「排除」：outOfScope 只是触发 absorb + listed 的一条规则，并非全部摘要都是范围外。“Hozo 已办”是真的已经吸收/打回/拒绝或代行，只剩记录。「Hozo 暂缓」不是用户延后；只有用户点过 Defer 才进「你延后的」。`pending` 只是旧的兼容计数（当前窗 due + 等窗口 + 错过窗口，不含 Hozo 暂缓 / 你延后的），UI 顶部不再用它做主动作数；看 `counts.dueNow`（现在要你处理）与 `counts.open`（未了结，含 Hozo 暂缓 / 你延后的）对齐新分组。

### 4.2 观测（Observability）

顶层 **观测** 是只读的本机自观测面（无遥测；不提供 rejudge / retry / act 等动作，动作仍在原来的窗口 / 卡片上）。四个子页共用顶部时间范围 **今天 / 24 小时 / 7 天 / 30 天 / 全部** 与 5 秒轮询；页头显示 **更新于 HH:MM:SS**。打开详情、trace 原文或别的 `details` 时轮询暂停，关闭后继续。

- **概览**：**此刻** 快照（daemon 心跳、未了结 / 现在要你处理 / Hozo 暂缓 / 你延后的、judge/prepare 配置、deep/glance 预算），**所选区间** 的收到 / 判断 / 转化 / 交付 / 判断估算成本 / p50·p95 / 错误与 fallback；活动图（收到、判断、转化、交付、成本可切；未记录的时段是斜线，不是 0）。按请求最新 allocation 的去向分布；**用量与成本** 来自 `usage.jsonl`（当前为全部 attention 调用，未按 stage 拆分，和判断成本重叠、不能相加）；最近活动；覆盖脚注。
- **路由**：最新一次 allocation 的请求 → 判断 → 处置 → 形式/桶 → 窗口 → 交付 → 结果 链，以及记录值 `reason`（含 raw code）；复判数、判断回退、被拦交付、判断错误；原因分布；最新路由记录。**只读最终 reason** —— 逐门槛过程（哪个 gate 命中 / 预算为何不足）尚未记录，未用当前 frame 重算历史。
- **判断与转化**：判断 Judge 按所选范围的全部 judge span 汇总（样本 n、p50/p95、错误率、fallback、cut 稳定率、errorKinds、recent/prior Δ、成本 = 已计价 span 之和 + 未计价 n 条）；最近 span 可展开，点 **查看调用 trace** 只读取该 trace 的元数据，原文要再显式点开。转化 Prepare 来自 ledger 的 `prepared` 事件：按请求最新 / 全部事件切换，显示 kind、engine（llm/template）与草稿；**延迟 / tokens / 成本 / 错误：已写入 state/stage-spans.jsonl，但本页尚未展示**（不显示假 0；`costKnown:false` 表示 unknown）。自主级别 0 时没有 prepared，空态会提示去 **Settings → Autonomy**。
- **请求**：搜索 ID 或标题、按账本事实筛选（已交付 / 已延后 / 已动作 / 自动处理 / 有错误）、展开一行看时间与字段；**请求轨迹** 用 `/api/trace` 显示 ledger 事件链；**查看调用 trace** 只在 judge span 有 `traceId` 时出现，按白名单 trace 文件名读取，不接受路径。
- 空态 / 未观测：所选区间无活动、无 judge 样本、有 judge 决策但没有 judge span、全部 rule、没有交付事件等都有专门文案。**未记录 ≠ 0**；分母为 0 显示 `—`；未知价显示 **成本未知**、不计入合计。`今天` 默认按本地日期；`24 小时` / `7 天` / `30 天` 是滚动窗口。

只读接口（需要 UI token）：`GET /api/observability?range=today|24h|7d|30d|all` 与 `GET /api/observability/trace?traceId=<id>&raw=1`（默认不含 prompt/output 原文）。数据仍来自 `ledger.jsonl`、`workspace/state/judge-spans.jsonl`、`workspace/state/usage/usage.jsonl`、`workspace/state/traces/*.jsonl`；估算成本不是账单。

## 5. 预算 / 窗口 / 域

- `windows`、`quiet`、`budget`、`allocation.reserve` 是真消费的。
- 普通 `form=now` 只在当前有激活的 **deep/medium** window 时 due（glance 不算）；没有活跃 window 时进入 等窗口（可 Pull now 立即处理）。只有 urgent 可以越过普通 window；now 也会记录 windowDate，过期未处理的 now 显示 错过窗口。新的 window 排期会记下 `windowDate`；过期未处理的 batch 变 `错过窗口`（可 Pull now），不再静默等到下一周。曾放到你面前（windowArrival）只是徽标，不再单独组成一个桶。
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
| 自主能力未启用 / Model 页显示「缺少 API Key」 | **Settings → Model** 看 **A_attn 未就绪 · 已就绪 N / 2** 与每阶段 chip；Today 的 readiness strip 有 **配置模型 →**。两个阶段都要真实模型 + API Key（mock 只算演示模型，不算就绪）。也可在 `%USERPROFILE%\.hozo\.env` 写 `DEEPSEEK_API_KEY=...`，再回 Model 页确认继承的生效值 |
| 域切换无效 | 目标 `frames/<domain>.md` 是否存在；Domain 面板是否高亮 |
| 端口冲突 | 应用用动态端口；CLI 用 `--port` / `--ui-port` |
| 想看 judge / prepare / 路由 / 成本 | 顶层 **观测**（Observability）：`概览 / 路由 / 判断与转化 / 请求` 四子页，带 `今天 / 24 小时 / 7 天 / 30 天 / 全部` 时间范围与 5 秒刷新（`更新于 HH:MM:SS`）。judge 汇总按所选区间重算（不再只算最近 50 条）；`judge` 数据在 `workspace/state/judge-spans.jsonl`，prepare 来自 ledger 的 `prepared` 事件；详情见 §4.2 |
| 想换模型 | **Settings → Model**：页首显示 **A_attn 未就绪 · 已就绪 N / 2** 与每阶段 chip；两个阶段分别配置 provider（deepseek/openai/custom/mock）、model、baseURL、key，保存写入 `hozo.config.json` 的 `attention.*`，新 key 用 Windows DPAPI 保护（`dpapi:` 密文），显示为掩码；表单预填生效值（继承全局 model / 环境变量），留空 key 保持不变。**「已就绪」是配置齐全，不等于连通**；**Test saved** 用已保存配置做一次最小调用（mock 会提示演示模型不能启用 A_attn、不算就绪）；改字段后先保存才能测；**Protect existing keys** 把旧明文 key 一次性迁移。2/2 后就绪块会按来源状态给出「回到当前窗 →」或「接入来源 →」 |
| 想换主题 | 顶部 **宣纸 / 夜墨** 按钮切换；同一套布局与字体，只换纸/墨 tokens；默认跟随系统，选择记在 localStorage |
| 想看卡片 | Inbox 卡为决策卡：prepared 结论为主标题 + 正文直接可读；meta 与 judge 理由次级；来源原文 + 六行桥 + 原始字段收在「来源原文/路由依据」折叠里；有 **展开摘要/细节** 时可直接渐进展开 |
| 想展开信号 | signal 类 `batch` 请求先给 `signal_line`；`pnpm attention disclose --id <id> --level summary` 展开摘要，`--level detail` 再展开细节 |
| 想重置 | 重命名 `%USERPROFILE%\.hozo\attention`；应用会重建 bootstrap 帧 |

## 8. 已知限制

- L2 动作仍是 dry-run：propose + confirm，不真正外发。
- 飞书 live 未接。
- DSH 集成：Settings→Connections 可安装 / 卸载并从 UI 检测注册；若显示未注册，按提示在 DSH 中运行 `dsh plugin --profile <profile> add <target>`（不自动改 DSH profile）。
- 多域只切帧 / 预算；sources / ledger 共享。
- Distinction 是最小 allocation cut；旧的 Debt 视图已拆成 `Hozo 暂缓`（form=defer，无用户 defer 事件）与 `你延后的`（terminal=deferred）。
- Pack 在交付卡只显示摘要（goal/state/changed/open）；完整 pack 文本仍用 CLI。
- sentinels 只有 debt / asset-review；阈值内置（3 天 / 周五 16:00）。
- NSIS 安装器未签名；SmartScreen 可能提示。
- 通知依赖 Windows 通知权限；Start at login 默认关闭，需在托盘菜单勾选。
- 无自动更新。
- 真实源回写（DSH 审批 / DSH 提问 / Claude PermissionRequest 的允许-拒绝）由 `pnpm attention start` 或已安装应用提供：两者共享同一 daemon 的 hook server、待决 broker 与 UI。旧 CLI 入口 `pnpm attention serve`（仅 hook）与独立 `pnpm attention ui` 不共享 broker，不能回答这些待决项，host 会回退到自身原生 UI；需要真实回写请用 `start` / 应用。
- DSH 回复（`replies:true`）：Hozo ledger 的 `dsh_reply` 事件是持久 outbox；DSH host plugin 轮询 `GET /hook/dsh/replies/next`（bearer），调公开 `ctx.sessionController.prompt`，再 `POST /hook/dsh/replies/ack`。`accepted` 只是 DSH inbox 接受，**不是完成**；只有关联 `turn/end`（`reply_request_ids` 含该 requestId）且 `reason.kind==='completed'` 才记 `completed`；`blocked/aborted/error` 等为 `failed`；submitted 超 120s 为 `timeout`/`ack_timeout`，accepted 超 30min 为 `timeout`/`completion_timeout`（UI「未确认」）。**只有 ack_timeout 与发前 failed 可用同一 replyId=requestId 重试**；completion_timeout 表示 DSH 已接受，同 id 重试会被 DSH 的 hasPromptRequest 去重而不会重跑，服务端拒绝且 UI 提示到 DSH 查看。同文本在提交中重复点击幂等；同 replyId 改文本 409。插件冷 session 拿不到 header 时 fail-closed（ack `session_unverified`，不 prompt）；turn_end POST 失败会带同一 `reply_request_ids` 重试；daemon 在 ingest 抛错时仍于 finally 记 reply outcome，spool 重放也幂等。DSH 非 focus 行（glance/等窗口/错过/暂缓/你延后的/只读摘要）也有折叠「处理 / 回复 DSH」详情入口；handled/closed/needsRepair 仍只读。`attention serve` 不支持回复（hook.json 无 reply URL），`attention ui` 单独也不轮询。
- Claude CLI 回复：Claude Stop 卡可在 Hozo 内回复；daemon spawn 已安装 claude.exe `--resume <uuid> -p --output-format stream-json --verbose --permission-mode manual --permission-prompts none`，回复写 stdin，续同一会话（校验 init/result session_id===目标）。发送前用 `claude agents --json` 检查：会话还开在终端/后台时拒绝（先在 Claude 退出，或用 background `claude stop`，再点重试）。状态 `submitting → running → succeeded | failed | unconfirmed`；Claude 无上游幂等键，超时/重启/EOF 都只是未确认且不会自动重发；仅发前失败可用同一 replyId 显式重试。只有带有效 UUID + cwd 的 Claude Stop（及 transcript end_turn）可回复，SubagentStop/PermissionRequest 等不可。`attention serve` / 独立 `ui` 不运行 runner。 所有可见行（focus 卡；glance/upcoming/missed/paused/deferred/digest/handled/closed/needsRepair）中可回复的 Claude Stop / DSH turn_end 都提供折叠的「处理 / 回复 Claude」/ DSH 回复 details，包括 `handled` 里 Hozo 自动吸收的 Stop（普通已办/closed/repair 行不受影响）；旧 Stop 行会标「旧卡（续到当前会话）」，提醒发送会作用于该会话当前状态；同一 turn 的 transcript alias 合并后不会把最新 Stop 误标旧卡。独立 `ui` 无 runner 时不显示回复/重试按钮，只显示不可用说明。需要 Claude Code ≥ 2.1.259。
- 观测（Phase A）的限制：prepare / transform 的 LLM 尝试现已写入 `attention/workspace/state/stage-spans.jsonl`（usage / cost / traceId / fallback / error；`costKnown:false` 表示 unknown，不冒充 0），但观测页尚未读取或展示它们；路由只有最终 `allocation.reason`，没有逐门槛记录；`usage.jsonl` 没有 stage 标记（不能按 judge/prepare 拆）；ledger 跨域共享，不能按 domain 过滤；没有 CSV 导出与保留策略设置；显示的成本是本地价目表估算，不是供应商账单。judge fallback span 的 tokens/cost/latency 合计失败的 runtime attempt 与 direct 成功；`traceId` 是 direct trace，`runtimeTraceId` / `runtimeStopReason` / `runtimeError` 指失败 attempt（`runtimeInputTokens` / `runtimeOutputTokens` 是其中 runtime 部分）。若失败 attempt 的 usage 不完整（`usageComplete:false`，如 agentLoop 中途抛错、可能有未上报步骤），合计 tokens 只是下界，span 标 `costKnown:false` / `usageIncomplete:true`，不计入 knownCost。
- judge / prepare / frame-draft 默认经 `agentLoop` + 只读 tools（`frame_context` / `ledger_similar` / `pack_summary`，另含 `memory_recall`）+ context + trace/usage 执行；`attention.runtime=false` 或 `HOZO_ATTENTION_RUNTIME=0` 可显式回退单次 generateText，direct 也传 stage 的 thinking / reasoningEffort。judge / prepare 的 runtime 失败会回退 direct：judge span 记 `fallback=runtime-error`，prepare 写 stage span 的 `fallback=runtime-error`。transform LLM 仅在 `HOZO_ATTENTION_TRANSFORM_LLM=1` 且 `attention.runtime` 开启时运行，失败保留 rule transform 并写 stage span + warn。frame-draft 配置了模型后失败直接报错（不静默回退规则模板）；只有未配置可用 judge/prepare 模型时才返回 rule fallback。UI 暂不展示运行时开关。
- 内化记忆：默认从 ledger 派生 scope 化记忆，并在 judge/prepare 注入「历史证据，不是事实」的只读 memory block（`memory_recall` 只读工具）；`HOZO_ATTENTION_MEMORY=0` 关闭 recall/injection 与 `memory_recall` 注册。`HOZO_AUTONOMY_CALIBRATION` 默认 `hold`（用 ledger 派生出的用户动作收紧对应 capability hold，只收紧不升级）；显式设 `observe` 只记 would-hold 审计，设 `off` 不计算。
- 记忆交互：普通卡的主按钮是「**收下（仅本地）**」（只写本地 acted，不发送给来源）；可编辑 prepared 文本区（「编辑预备内容」）把 `editedText` 经 `/api/act` 写入 acted（服务端与 latest prepared 比较派生 `edited`）；DSH 问题 resolution 只记无内容 choice；`GET /api/memory` 与 `POST /api/memory/ack|retire`（以及 `pnpm attention memory …`）可查看/确认/退役记忆；`reviewMemory` 生成 scoped learning proposals，`learning list/apply` 与 `/api/learning` 使用统一列表；静态 autonomy evidence 门槛已移除；自主等级默认 3（最高），可向任一方向直接调整（不再限制一次一级）；`actionGrants` 默认空，bounded_act 仍需逐项精确授权。
- Harness 的 memory 复用 `memory/search` 的 tokenizer / BM25（`similarRequests` 与 `recallForRequest`）；memory store、rag、skills 的加载器尚未接入 attention；security 仅部分复用（secret / roles），hooks / bash-classifier 未接入；context/defense 也未接入 agentLoop。未接能力是明确降级，不冒称完整 harness。
- urgent 目前由 deadline 紧急 override 标记（不是请求方自述）；默认开启、可越过普通 window，`never` 永不越过。**Settings → General → Urgent notifications** 可启用/关闭（Enabled）并选通知粒度（Granularity: Count / Detail），持久化在 `state/ui-prefs.json`。普通 due 不发系统通知，只有 urgent due 数增加才发。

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
pnpm package:portable
```

产品定义看 [ATTENTION-CHARTER.md](ATTENTION-CHARTER.md)；一页速读看 [ALIGNMENT.md](ALIGNMENT.md)；实现细节与内部迁移记录不在公开快照中。
