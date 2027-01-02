# hozo-source-bridge（本地原型）

> 状态：**公开源码原型（GitHub `JankinLee/hozo`，`integrations/hozo-source-bridge/`）；npm 尚未发布，当前包版本 0.2.0**。除“提交注意力请求”外，0.2.0 增加了**可选的显式选择回复通道**：仅当 Hozo 来源配置了本地回复文件（`reply.path`）且 Owner 在 Hozo 卡片上点击某个选项时，Hozo 才把该选择追加写入回复文件；本桥的 `hozo_wait_for_decision` / CLI `wait` 读取它。选项可以由调用方通过 `options` 提供（来源选项优先）；调用方不提供时，Hozo 也可以把 A_hozo 生成的价值路径（M10）作为可选路径返回，并在答案中标记 `optionSource: "hozo.m10"`。已在临时隔离环境用真实 Hozo daemon（注入 judgeFn、未发真实模型请求、未使用 live 数据）验证：Sources UI 后端路由添加来源（含 `replyPath`）→ baseline → bridge 提交带 `options` 的请求 → request_received/Judge/allocation → `/api/inbox` 卡片出现 `bridge.choice` 选项 → `/api/resolution` 写入回复文件与本地 resolution（`submitted`，无来源回执）→ 重试幂等。选项按钮的显示、点击、本地写入与关闭文案已在真实 Chrome（无头）DOM 中验证（`src/attention/transport/ui.spec.ts`）；尚未通过 Sources UI 表单填写 Reply file 并点击添加来源（该字段由 `/api/sources/add` 测试覆盖），也尚未在外部 MCP 宿主接入验收。本桥不提供原生审批/执行能力，不拦截原生审批，不回写来源，也不接管 Hozo 的 Frame、判断、预算、窗口或回执。

## 它是什么

- 一个零依赖的本地 JSONL Source Bridge + stdio MCP Server，复用 Hozo **现有**的自定义 JSONL 来源（Sources → Add source，`adapter: jsonl`），不新增 Source 类型。
- MCP 工具 `hozo_request_attention({ summary, id?, options? })` 把一条 `{ attentionId, status: "pending", summary, options? }` 记录追加到启动时指定的 JSONL 文件。Hozo 的 daemon 在下一次 tick 读取后，按正常流程进行 Judge / Prepare / 分配 / 预算与呈现。
- 可选的 `options` 限 1–6 项，每项 `{ id?, label, description? }`（id 缺省为 `o1`…`o6`）。Hozo 只在该来源配置了本地回复文件并且卡片轮到 Owner 时，才把它显示为选择按钮；没有配置回复文件时，options 只作为请求数据留存，不能点击。没有提供 `options` 时，只要同一来源可回传，Hozo 也会把 Judge 的 `value_tradeoff` M10 路径（≥2 条）显示为按钮；两者都有时来源选项优先，不会混用。
- 显式选择：Owner 点击后，Hozo 将一行 `hozo.bridgeChoice.v1` 追加到来源配置的本地回复文件，并在 Hozo ledger 记录本地 resolution（`capability: bridge.choice`、`status: submitted`、`verbLabel`、无来源回执）与本地 `acted`。来源读取文件本身从不被修改。答案可带 `optionSource`（`source` / `hozo.m10`）、`description`（选项说明或 M10 路径影响）和 `recommended`（仅推荐，不等于代决）。
- MCP 工具 `hozo_wait_for_decision({ attentionId, timeoutSeconds? })` / CLI `wait` 只读取该本地回复文件；必须用 `--answers <path>` 或 `HOZO_SOURCE_BRIDGE_ANSWERS` 指定与 Hozo `reply.path` 相同的文件。超时只表示“目前没有答案”，不是拒绝、批准或回执。
- `summary` 限 400 字符（与 Hozo 通用源显示预览上限一致），空白折叠为单行；不要传入 token、凭据、原始工具参数、私人转录或大段代码。
- 文件路径在启动 MCP Server 时确定（`--file` 或 `HOZO_SOURCE_BRIDGE_FILE`；回复文件用 `--answers` 或 `HOZO_SOURCE_BRIDGE_ANSWERS`），MCP 调用方不能通过工具参数改写路径。
- MCP Server 进程内有滑动窗口提交上限：默认每分钟 10 次已接受请求，可用 `HOZO_SOURCE_BRIDGE_MAX_PER_MINUTE`（正整数，1–1000）覆盖；重启或新进程会重置。超限时不写文件并返回工具错误；参数校验失败不消耗额度。CLI `submit` 不经过该限制。

## 它不是什么（边界）

- **不会自动返回用户决定**：提交工具只确认已追加请求。Owner 未在 Hozo 中点击选项（或来源未配置回复文件）时，调用方拿不到答案；Hozo 也可能判断、延后、合并、忽略或暂存该请求。等待超时不是拒绝。
- **不是来源审批通道**：不会 approve/deny/execute，不替用户批准工具调用，不提供自动回答/批准；原生权限弹窗仍由宿主处理。显式选择只表示“Owner 选择了该项”，不授权 Hozo 或调用方执行任何操作。
- **不回写来源、不伪造回执**：不写入来源读取文件；Hozo 的 `bridge.choice` 记录是本地文件交付，`submitted` 表示“已写入本地回复文件、发起方未确认”，没有来源回执。回复文件中的 answer 行也不是 Claude/Codex/DSH 原生回执。
- **没有发起方 ack 回传**：本版本没有从 agent 写回 Hozo、把本地 `submitted` 升级为 `succeeded` 的确认通道；需要真正来源回执时，请使用来源原生协议或功能较完整的适配器。
- **不是生产接口**：无鉴权、无多用户隔离、不暴露到网络；MCP Server 只有进程内提交上限（不是完整配额/权限系统），回复文件也没有访问控制，适合本地原型和后续真实需求验证。
- **未在真实第三方 MCP 宿主上验证**：目前只有本仓库的协议级 stdio 测试（initialize / tools/list / tools/call）。

## 使用前提与顺序（重要）

Hozo 的通用 JSONL 来源在首次扫描时会把已有行当作 baseline 跳过（`backfill` 关闭时）。因此必须先建空文件并让来源完成一次扫描，再提交。要接收显式选择，还需要在 Hozo 中为来源配置一个不同的本地回复文件：

1. 初始化空文件（可同时建回复文件）：
   ```sh
   node integrations/hozo-source-bridge/cli.mjs init --file <bridge-file> --answers <answers-file>
   ```
   `init` 会输出对应的 Hozo 配置片段；`reply.path` 只会在传入 `--answers` 时出现。
2. 在 Hozo Sources → Add source 添加来源（或编辑 `sources.yaml`）：
   - `path`: `<bridge-file>`
   - `adapter`: `jsonl`
   - `key`: `attentionId`
   - `summary`: `summary`；`status`: `status`
   - `backfill`: **不要勾选**
   - 可选 `reply.path`: `<answers-file>`（Sources 表单里的 **Reply file (optional)**；必须是绝对路径、普通文件目标，不能是符号链接；不能通过大小写/符号链接/硬链接别名指向任一来源读取文件，也不能位于任一来源读取目录内；各来源回复路径必须唯一）。只有配置后，来源提供的 `options` 或 Hozo 生成的 M10 路径才会在到期卡片上变成可点击选择。
   - 启用该来源，等待 daemon 至少完成一次轮询（空文件 → 无新请求）。
3. 在 MCP 宿主中配置本服务器；启用显式选择时同时传 `--answers`：
   ```json
   {
     "mcpServers": {
       "hozo-attention": {
         "command": "node",
         "args": ["<absolute-path-to-repo>/integrations/hozo-source-bridge/mcp-server.mjs", "--file", "<bridge-file>", "--answers", "<answers-file>"]
       }
     }
   }
   ```
   本仓库尚未发布 npm，以上是当前本地/源码运行方式。`npm pack`/安装后的包提供两个 bin：`hozo-source-bridge`（CLI）与 `hozo-source-bridge-mcp`（MCP Server）；npm 发布前请继续使用仓库路径或本地打包产物。
4. 调用 `hozo_request_attention`。每次调用追加一行，例如：
   ```json
   {"attentionId":"bridge-abc123","status":"pending","summary":"需要你选择发布路径。","options":[{"id":"adopt","label":"采纳方案 1"},{"id":"hold","label":"暂缓"}]}
   ```
   Hozo 下一次轮询会将其作为自定义来源（来源 id 可自行命名）的请求处理。只有来源配置了 `reply.path` 且卡片轮到 Owner 时才显示选项按钮；未到期的请求即使直接调用 `/api/resolution` 也会被拒绝（`not_due`，已有答案的重试/修复除外）。不传 `options` 也可以提交：Hozo 若判断为 `value_tradeoff`，会把 M10 路径作为可回传的选项。
5. 需要答案时调用 `hozo_wait_for_decision({ attentionId: "bridge-abc123", timeoutSeconds: 60 })`（或 CLI `wait`）。只有 Owner 在 Hozo 点击某个选项后，答案才会出现。

## 显式选择与等待的语义

Owner 在 Hozo 卡片点击某个选项后，Hozo 写入回复文件的一行示例：

```json
{"schema":"hozo.bridgeChoice.v1","answerId":"bridge-answer-…","requestId":"agent-bridge:bridge-abc123:pending","source":"agent-bridge","sourceKey":"bridge-abc123","optionId":"adopt","label":"采纳方案 1","optionSource":"source","description":"可选说明","decidedAt":"2027-01-02T10:00:00.000Z"}
```

- 用 `sourceKey`（即提交时的 `attentionId`，不依赖 Hozo 来源 id）或 `requestId` 关联；`optionId` 是提交时 `options[].id`（或 Hozo M10 路径的内容寻址 id），`label` 是当时显示/返回的选项文字。若 `optionSource` 为 `hozo.m10`，表示这是 Hozo 在来源未提供 options 时生成的价值路径；`description` 是路径影响，`recommended` 只是推荐，仍由 Owner 确认。路径被重新判断替换后，旧 id 的新点击会 fail closed；已记录答案的幂等重试仍可成功。
- Hozo 侧不会改动来源读取文件；卡片选择只处理一次，同一请求重试同一选项是幂等的，换选项会被拒绝。等待工具不会因为超时返回成功或拒绝。
- 本地记录没有来源回执：Hozo UI 会显示“已写入回复文件（发起方未确认）”。若调用方需要确认、审批执行或来源回执，请走对应来源的原生能力。
- 选择与 Hozo 普通「收下」共用投放预算门槛：若卡片尚无 delivery 且预算不足，Hozo 会要求 Owner 明确确认覆盖，并在 ledger 记 `override: true` 的 delivery/acted；已有 delivery 不重复计入。
- 回复文件可能包含尚未被 agent 读取的 Owner 选择；请把它当作本地敏感文件，不要提交到公共仓库或日志。

## 直接 CLI 使用（不经 MCP）

```sh
node integrations/hozo-source-bridge/cli.mjs submit --file <bridge-file> --summary "需要你选择发布路径" --id choice-1 \
  --option "采纳方案 1" --option "暂缓"
node integrations/hozo-source-bridge/cli.mjs wait --answers <answers-file> --id choice-1 --timeout 60
```

- `--option <label>` 可重复，auto id 为 `o1`、`o2`…；需要显式 id 时用 `--options-json '[{"id":"adopt","label":"采纳"}]'`。
- 可传 `--id <id>` 指定稳定 id；bridge 在重试时不会自行去重，重复调用会追加多条记录。`--timeout` 为 0–3600 秒，0 表示只检查一次；超时输出 `answered: false`，退出码仍为 0。

## 文件与依赖

- `bridge.mjs`：库（`initBridgeFile` / `initAnswerFile` / `appendAttentionRequest` / `normalizeOptions` / `readBridgeAnswers` / `waitForBridgeAnswer` / `normalizeSummary` / `SOURCE_FIELDS` / `ANSWER_SCHEMA`）。
- `cli.mjs`：`init` / `submit` / `wait`；bin `hozo-source-bridge`。
- `mcp-server.mjs`：stdio MCP Server；工具 `hozo_request_attention` 与 `hozo_wait_for_decision`；协议版本 `2024-11-05`（与本仓库现有 MCPClient 一致）；bin `hozo-source-bridge-mcp`。
- `LICENSE`：Apache-2.0（与仓库根一致）；`package.json` 的 `files` 含全部实现、README 与 LICENSE。
- 无第三方依赖；Node.js ≥ 20。

## 本地验证（当前）

```sh
node --import ./scripts/test-clock.mjs --import tsx --test --test-concurrency=1 src/attention/integration/hozo-source-bridge.spec.ts
```

测试覆盖（8 项）：包元数据；空文件 baseline 后追加由现有 `readJsonlSourceFile` 读出一条约请求；输入校验；CLI init/submit 与新增的 options/wait；stdio MCP 的 initialize、tools/list、tools/call（含 options 与 `hozo_wait_for_decision`）、未知工具/参数错误及**进程内速率上限**；**真实 `startAttentionDaemon` 临时隔离测试**（Sources API 添加来源 → baseline → 轮询 → 注入 judgeFn → allocation → `/api/status.sources`）；以及**显式选择端到端隔离测试**（来源带 `replyPath` → 带 options 的请求 → `/api/inbox` 出现 `bridge.choice` 且只在到期卡片上 → `/api/resolution` 写回复文件 → ledger 本地 `submitted` 无回执 → 重试幂等 → 读取文件未改）。不调用真实模型、不触碰 live 数据；测试使用临时目录并清理。

Hozo 侧的核心逻辑另有单元测试：`src/attention/application/bridge-choice.spec.ts`（来源选项与 A_hozo M10 路径回退/优先级、M10 答案元数据与幂等重试、路径别名/符号链接/目录包含、到期写入、预算形式与审计、账本批量失败修复、不制造 ack 超时等）、`src/attention/adapters/sources/generic.spec.ts`（options 映射与完整性）、`src/attention/infrastructure/sources.spec.ts`（回复路径冲突与清理）和 `src/attention/core/source-options.spec.ts`；`src/attention/transport/ui.spec.ts` 中另有真实 Chrome（无头）DOM 测试，验证来源选项主卡片/提示、点击后通知与关闭记录文案、预算覆盖确认、以及来源未提供 options 时 A_hozo M10 路径按钮/「Hozo 根据判断给出的路径」提示与 optionSource 答案。

## 未验证 / 待办

- Sources UI 表单填写 Reply file 并点击添加/启用（尚未验收；目前用真实 daemon 的 `/api/sources/add`、`/api/inbox`、`/api/resolution` 验证了后端路径与返回结构；选项按钮本身已在真实 Chrome 无头 DOM 测试中验证，但这不是人工 CUA 验收）；
- 真实第三方 MCP 客户端接入（尚未验收，仅有协议级 stdio 测试）；
- 发起方 ack 通道（把本地 `submitted` 升级为来源确认）尚未实现；
- npm 发布尚未做（本机 `npm whoami` 返回 ENEEDAUTH，需先登录 npm）；0.2.0 的 `npm pack`（6 个文件，18,112 bytes）与临时离线安装已验证：两个 bin 存在，CLI help 正常，安装后 `bridge.mjs` 导出包含 `normalizeOptions` / `readBridgeAnswers` / `waitForBridgeAnswer` 等；尚未经真实 npm registry 发布/安装验证；
- 在 live Hozo 上启用回复通道并在真实工作流中验证，需由 Owner 决定是否给 live 来源添加 `reply.path`；本轮未擅自改 live 配置。
