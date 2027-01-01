# hozo-source-bridge（本地原型）

> 状态：**公开源码原型（GitHub `JankinLee/hozo`，`integrations/hozo-source-bridge/`，随 commit `32b60db` 公开）；npm 尚未发布**。已在临时隔离环境用真实 Hozo daemon（注入 judgeFn、未发真实模型请求、未使用 live 数据）验证：通过 Sources UI 后端路由 `POST /api/sources/add` 添加来源 → baseline → bridge 提交 → request_received/Judge/allocation，并在 `/api/status.sources` 看到该来源（enabled/detected + 轮询时间戳）；尚未在真实浏览器 DOM 中点击 Sources UI 查看请求卡，也尚未在外部 MCP 宿主接入验收。当前只实现“提交注意力请求”的软通道（submit-only）：不返回用户决定、不回写来源、不拦截或代替任何原生审批，也不接管 Hozo 的 Frame、判断、预算、窗口、回执或来源配置。

## 它是什么

- 一个零依赖的本地 JSONL Source Bridge + stdio MCP Server，复用 Hozo **现有**的自定义 JSONL 来源（Sources → Add source，`adapter: jsonl`），不新增 Source 类型，也不改 Hozo 核心。
- MCP 工具 `hozo_request_attention({ summary, id? })` 只把一条 `{ attentionId, status: "pending", summary }` 记录追加到启动时指定的一个 JSONL 文件。Hozo 的 daemon 在下一次 tick 读取该来源后，按正常流程进行 Judge / Prepare / 分配 / 预算与呈现。
- `summary` 限 400 字符（与 Hozo 通用源显示预览上限一致），空白折叠为单行；不要传入 token、凭据、原始工具参数、私人转录或大段代码。
- 文件路径在启动 MCP Server 时确定（`--file` 或 `HOZO_SOURCE_BRIDGE_FILE`），MCP 调用方不能通过工具参数改写路径。
- MCP Server 进程内有滑动窗口提交上限：默认每分钟 10 次已接受请求，可用 `HOZO_SOURCE_BRIDGE_MAX_PER_MINUTE`（正整数，1–1000）覆盖；重启或新进程会重置。超限时不写文件并返回工具错误；参数校验失败不消耗额度。CLI `submit` 不经过该限制。

## 它不是什么（边界）

- **不返回用户决定**：工具只确认已追加到文件；Hozo 可能判断、延后、合并、忽略或暂存该请求，调用方不能假定得到回答。
- **不 approve/deny/execute**：不替用户批准工具调用，也不提供任何自动批准/回答/回复路径；原生权限弹窗仍由宿主处理。
- **不回写来源**：不写入 Hozo ledger、不发送回复、不生成回执、不冒充 Claude/Codex/DSH 适配器，也不把 Magpie 当 Source/注意力通道。
- **不是生产接口**：无鉴权、无多用户隔离、不暴露到网络；MCP Server 只有进程内提交上限（不是完整配额/权限系统），适合本地原型和后续真实需求验证。
- **未在真实第三方 MCP 宿主上验证**：目前只有本仓库的协议级 stdio 测试（initialize / tools/list / tools/call）。

## 使用前提与顺序（重要）

Hozo 的通用 JSONL 来源在首次扫描时会把已有行当作 baseline 跳过（`backfill` 关闭时）。因此必须先建空文件并让来源完成一次扫描，再提交：

1. 初始化空文件：
   ```sh
   node integrations/hozo-source-bridge/cli.mjs init --file <bridge-file>
   ```
2. 在 Hozo Sources → Add source 添加来源（或在 `sources.yaml` 中添加等价配置）：
   - `path`: `<bridge-file>`
   - `adapter`: `jsonl`
   - `key`: `attentionId`
   - `summary`: `summary`
   - `status`: `status`
   - `backfill`: **不要勾选**
   - 启用该来源，等待 daemon 至少完成一次轮询（空文件 → 无新请求）。
3. 在 MCP 宿主中配置本服务器，例如：
   ```json
   {
     "mcpServers": {
       "hozo-attention": {
         "command": "node",
         "args": ["<absolute-path-to-repo>/integrations/hozo-source-bridge/mcp-server.mjs", "--file", "<bridge-file>"]
       }
     }
   }
   ```
   本仓库尚未发布 npm，以上是当前本地/源码运行方式；源码已在公开 GitHub 仓库中。`npm pack`/安装后的包提供两个 bin：`hozo-source-bridge`（CLI）与 `hozo-source-bridge-mcp`（MCP Server）；npm 发布前请继续使用仓库路径或本地打包产物。
4. 调用 `hozo_request_attention`。每次调用追加一行，例如：
   ```json
   {"attentionId":"bridge-abc123","status":"pending","summary":"需要你确认发布窗口；这是软通道通知，不会返回决定。"}
   ```
   Hozo 下一次轮询会将其作为自定义来源（来源 id 可自行命名）的请求处理。

## 直接 CLI 提交（不经 MCP）

```sh
node integrations/hozo-source-bridge/cli.mjs submit --file <bridge-file> --summary "需要你看一下这件事"
```
可传 `--id <id>` 指定稳定 id；bridge 在重试时不会自行去重，重复调用会追加多条记录。

## 文件与依赖

- `bridge.mjs`：库（`initBridgeFile` / `appendAttentionRequest` / `normalizeSummary` / `SOURCE_FIELDS`）。
- `cli.mjs`：`init` / `submit`；bin `hozo-source-bridge`。
- `mcp-server.mjs`：stdio MCP Server；单工具 `hozo_request_attention`；协议版本 `2024-11-05`（与本仓库现有 MCPClient 一致）；bin `hozo-source-bridge-mcp`。
- `LICENSE`：Apache-2.0（与仓库根一致）；`package.json` 的 `files` 含全部实现、README 与 LICENSE。
- 无第三方依赖；Node.js ≥ 20。

## 本地验证（当前）

```sh
node --import ./scripts/test-clock.mjs --import tsx --test --test-concurrency=1 src/attention/integration/hozo-source-bridge.spec.ts
```

测试覆盖（6 项）：包元数据（两个 bin、Apache-2.0、files 与 LICENSE）；空文件 baseline 后追加由现有 `readJsonlSourceFile` 读出一条约请求；输入校验（空/超长 summary、非法 id、额外参数）；CLI init/submit；stdio MCP 的 initialize、tools/list、tools/call、未知工具/参数错误及**进程内速率上限**（设为 1 次/分钟后第二次有效提交被拒绝且不写文件）；**真实 `startAttentionDaemon` 临时隔离测试**——通过临时 `HOZO_HOME`/`HOZO_ATTENTION_DIR`/`HOZO_CONFIG`、空 `sources.yaml` 与账本：经 UI token 调 `POST /api/sources/add` 添加来源，再验证 baseline → 来源轮询 → 注入的 `judgeFn` → allocation 与 `/api/status.sources`，不调用真实模型、不触碰 live 数据。测试使用临时目录并清理。

## 未验证 / 待办

- 真实浏览器 DOM 中通过 Sources UI 点击添加/启用并看到来源页与请求卡（尚未验收；已用真实 daemon 的 `/api/sources/add` API 与 `/api/status.sources` 验证后端路径，不是 DOM 验收）；
- 真实第三方 MCP 客户端接入（尚未验收，仅有协议级 stdio 测试）；
- GitHub 公开源码已发布（commit `32b60db`）；npm 发布尚未做（本机 `npm whoami` 返回 ENEEDAUTH，需先登录 npm）；本地 `npm pack` 0.1.0（12365 bytes）及临时离线安装已验证：tarball 含 LICENSE/package.json/README.md/bridge.mjs/cli.mjs/mcp-server.mjs，安装后两个 bin 存在，`hozo-source-bridge --help` 退出 0。
- 之后若要“返回用户决定”，需要单独设计 Hozo 的 agent-initiated 回答/等待路径与真实来源回执语义，不能由本桥或 MCP 工具自行伪造。
