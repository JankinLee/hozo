# Magpie 作为可选 Judge/Prepare 网关

> 状态：**已在本机真实 Magpie 0.1.8185 上完成受控 smoke 与 Agents UI 验收（2027-01-02）**：从独立公开仓库 `JankinLee/magpie-agent-hozo` 安装插件后，通过 CLI 与 Agents UI 均可选择 `deepseek/deepseek-flash`；Judge/Prepare 经 `http://127.0.0.1:3425/v1` 真实调用并返回 `OK`。UI 确认断开并还原后，配置恢复为 598 bytes 且 SHA-256 与接入前备份一致。非 DeepSeek 模型、完整 Hozo daemon 端到端链路、其他 Magpie 版本与 npm 发布仍未覆盖。Magpie 只是可选的模型路由/网关，不是 Hozo 的 Source、审批通道或注意力通道。

## 边界

- **只负责模型调用**：Hozo 的 Judge 与 Prepare 把模型请求发到 Magpie 网关；路由由 Magpie/所选上游负责。Hozo 的 Frame、判断、窗口、预算、来源、审批/提问、回复与来源回执仍全部由 Hozo 自己处理。
- **不是 Source**：Magpie 不接收、不转发、不判断 Hozo 的注意力事件、审批、提问或回执；不要用 Magpie 的模型请求推断注意力请求。
- **可选**：去掉 Judge/Prepare 的 Magpie 覆盖即可回到原来的 provider 配置；Hozo 不硬依赖 Magpie。模型不可用或网关请求失败时不会静默切换到别的模型；smoke 失败即报告失败。
- 不要把真实上游供应商 key 写进 Hozo；Hozo 只需要 Magpie 网关的 key。

## 本机真实验证（Magpie 0.1.8185，2027-01-02）

- 环境：Windows；Magpie `0.1.8185`（`GET /api/hello` 返回 `{"name":"magpie","version":"0.1.8185"}`）；插件先后以本地目录与独立 GitHub 仓库安装：`magpie plugin add ./integrations/magpie-hozo-agent`（本地路径）及 `magpie plugin add --yes github:JankinLee/magpie-agent-hozo`（GitHub 分发），`magpie ls` 出现 Hozo 行，Agents 页展开后也可见 Hozo 行。
- 选择模型：`magpie hozo deepseek/deepseek-flash`。写入 `~/.hozo/hozo.config.json` 的字段为 `model.name=deepseek/deepseek-flash`、`provider=deepseek`、`baseURL=http://127.0.0.1:3425/v1`、`apiKey=magpie-hozo`（长度 11）；`attention.judge` 与 `attention.prepare` 同样写入该模型/网关/key。
- **alias 观察**：`magpie hozo` 显示 `magpie/deepseek/deepseek-flash`（Magpie 对 Agent 的展示前缀），而 Hozo 配置与 `/v1/models` 使用 `deepseek/deepseek-flash`。
- **恢复验证**：`magpie hozo disconnect` 后配置文件 SHA-256 与连接前备份完全一致（前缀 `03B809FA3541`）；再次 connect/disconnect 也恢复一致。
- **UI 验收**：在 Magpie 窗口的 Agents 页展开“显示其余 1 个”后看到 Hozo 行（`~\.hozo\hozo.config.json`、`deepseek-flash`、详情、开关）。点击“将 Hozo 接入 magpie”后行内显示“magpie 的模型在 Hozo 的模型列表里”，模型按钮为 `DeepSeek V4.1 Flash`，helpText 为 `模型：magpie/deepseek/deepseek-flash · DeepSeek · via magpie`；磁盘配置变为 `model.name=deepseek/deepseek-flash`、网关 `http://127.0.0.1:3425/v1`、key 长度 11，`magpie hozo` 显示 `magpie/deepseek/deepseek-flash`。再次点击开关，在“断开 Hozo 和 magpie？”弹窗点击“断开并还原”后，配置恢复 598 bytes 与原 SHA-256（`03B809FA354104FBD411D8A312103C6FBDC42D4A72D396E7CB01A3F92DEFDCBE`）。
- **真实 smoke**：`pnpm smoke:magpie` 只读检查成功（两阶段 `keyPresent=true`、`modelListed=true`，未发生生成请求）；`pnpm smoke:magpie -- --live` 两阶段均返回 `OK`（Judge 390ms、Prepare 385ms），`providerOptionsApplied=true`，无重试/无 fallback。
- **本机环境限制**：Magpie 0.1.8185 首次尝试下载 Bun 1.5.0 时 GitHub 下载在本机超时；本次 CLI/插件宿主通过 `MAGPIE_BUN` 指向已有缓存 Bun 1.4.5 完成验证。这是本机网络/运行时变通，不是其他环境的必需配置。
- 该 smoke 验证的是 Hozo 模型层（`createAttentionModel` + `attentionStageProviderOptions` + `generateText`）的受控调用，不是完整 Hozo daemon 的 Judge/Prepare→来源→回执验收。

## 手动配置预设

在 Hozo 配置（默认 `~/.hozo/hozo.config.json`，或 `HOZO_CONFIG` 指向的文件）中，把 Judge 与 Prepare 指向 Magpie：

```json
{
  "attention": {
    "judge": {
      "provider": "deepseek",
      "name": "deepseek/deepseek-flash",
      "baseURL": "http://127.0.0.1:3425/v1",
      "apiKey": "magpie-hozo"
    },
    "prepare": {
      "provider": "deepseek",
      "name": "deepseek/deepseek-flash",
      "baseURL": "http://127.0.0.1:3425/v1",
      "apiKey": "magpie-hozo"
    }
  }
}
```

- 保留 `${...}` / `.env` 里的真实上游 key 给 Magpie；Hozo 侧不要放上游 key。
- `name` 必须是 Magpie 的**完整模型 id**（`<provider>/<model>`）并且出现在 `/v1/models` 中；`deepseek/deepseek-flash` 是本机 0.1.8185 验证过的示例，其他版本以实际列表为准。
- 真实 Magpie 0.1.8185 中，Agent 插件写入的 `gateway.key` 恰好是 `magpie-hozo`（长度 11），与手动预设一致；其他 Magpie 版本以实际分配的 key 为准，不要把 key 写进仓库。
- `provider: "deepseek"` 保留 Hozo 的 DeepSeek thinking/reasoningEffort 选项。非 DeepSeek 模型需要 `provider: "openai"`（或 `custom`）经 Magpie 的 OpenAI 兼容 Chat 网关；这条路径**尚未在运行中的 Magpie 上验证**。
- 修改配置后重启 Hozo 进程，使其重新加载 Judge/Prepare。也可以用 Magpie Agent 插件让 Magpie 写入这些键；该插件已在本机 Magpie 0.1.8185 上通过 CLI 与 Agents UI 完成选择、写入与恢复验收，也已通过 `github:JankinLee/magpie-agent-hozo` 安装。npm 尚未发布，Magpie 插件页/市场内点击安装仍未验收。

## 受控 smoke：`pnpm smoke:magpie`

脚本：[scripts/magpie-gateway-smoke.mjs](../scripts/magpie-gateway-smoke.mjs)。它**不修改 Hozo 配置、不启动/停止 Magpie、不写 Hozo 账本、不触发来源或回执**。

```sh
# 默认只读：读取 Hozo 解析后的两阶段配置；检查 127.0.0.1/localhost 的 Magpie：
# GET /api/hello；GET /v1/models（带 Hozo 配置中的 key）；确认配置的完整模型 id 在列表里。
pnpm smoke:magpie

# 指定配置文件（也支持 HOZO_CONFIG 环境变量）：
pnpm smoke:magpie -- --config /path/to/hozo.config.json

# 显式发出真实小请求（会消耗 Magpie/上游配额）：
pnpm smoke:magpie -- --live
```

- **默认不生成**：无 `--live` 时不会向 `/chat/completions` 发请求。
- **`--live` 才真实调用**：通过 Hozo 的真实模型层（`createAttentionModel` + `attentionStageProviderOptions` + `generateText`）分别对 Judge 与 Prepare 发一个小请求，prompt 为「只回复 OK」；`maxRetries: 0`，20 秒超时，无 fallback。只有显式传入 `--live` 才执行。
- **安全约束**：只允许 loopback `http` 网关（`localhost` / `127.0.0.1` / `::1`），非 loopback 直接拒绝且在发任何请求前失败；输出不含 API key；错误信息中的 key 会被 redact；只读检查 6 秒超时。
- **失败语义**：`/api/hello` 失败、`/v1/models` 非 2xx/非 OpenAI 兼容 `data` 数组、配置的模型不在列表、key 缺失、provider 不是 `deepseek`/`openai`/`custom`、模型 id 不是完整 `provider/model`、baseURL 不是 loopback http，或 `--live` 调用返回空文本，都会以非零退出并输出 `MAGPIE_SMOKE_FAILED: ...`，不会静默降级。

## 已记录的 alias 与上游限制

- **alias/模型列表随 Magpie 版本与上游变化**：`/v1/models` 在本机列出 `deepseek/deepseek-flash`；`magpie hozo` 展示为 `magpie/deepseek/deepseek-flash`；Hozo 配置使用完整上游模型 id。其他版本/Alias 以实际 `/v1/models` 与 Magpie 版本为准。
- **鉴权 key**：0.1.8185 的 Agent gateway key 实测为 `magpie-hozo`（长度 11），与预设一致；其他版本是否相同待验证。
- **非 DeepSeek 模型**：`openai`/`custom` 映射未针对运行中的 Magpie 实测。
- **上游限制**：Magpie/所选上游的速率、额度、上下文/模型别名与失败语义由 Magpie/上游负责；Hozo 不做静默替代模型。
- **未完成的验收**：经 Magpie 的完整 Hozo daemon 判断/呈现/来源/回执链路尚未验收；`--live` 只验证模型层的受控调用。手动编辑配置的路径尚未单独实测（真实验证使用 Agent 插件写出的等价键值）。

## 与 Magpie Agent 插件的关系

- 手动预设：直接编辑 Hozo 的 Judge/Prepare 覆盖，自己管理 Magpie key/model/baseURL。
- [Magpie Agent 插件](../integrations/magpie-hozo-agent/README.md)：Magpie Agents 页增加 Hozo 一行，由 Magpie 写/恢复 `~/.hozo/hozo.config.json` 的模型配置；单选择器限制（Judge/Prepare 共用所选模型）必须保留。插件在独立公开仓库 `JankinLee/magpie-agent-hozo` 分发，已在本机 0.1.8185 通过 CLI 从 GitHub 安装，并通过 Agents UI 选择、断开恢复；npm 尚未发布，Magpie 插件市场内安装未验收。
