# Magpie Agent plugin: Hozo

> 状态：**已在本机 Magpie 0.1.8185 上本地安装并通过 CLI 验证选型、配置写入/恢复**（Hozo 行出现在 `magpie ls`），源码已公开在 GitHub 仓库 `JankinLee/hozo` 并添加了 `magpie-plugin` topic；**npm 尚未发布**，因此作为大仓子目录插件尚未在 Magpie 插件页/市场发现，也未在 UI Agents 页点击验收。插件只管理 Hozo 的 Judge/Prepare 模型配置；不接收、不转发 Hozo 的注意力请求、审批、提问、回复或回执，也不是 Magpie 的 Source/工具插件。

## 用途

- 在 Magpie 的 Agents 页增加 Hozo 一行：用户选择一个 Magpie 模型/路由后，Magpie 把所选模型 id 与网关地址、分配给 Hozo 的 gateway key 写入 `~/.hozo/hozo.config.json`；关闭/切回时 Magpie 按 key 恢复原值（包括原有的 DPAPI 加密 key 与其他设置）。
- 映射：`model.name` = 所选 Magpie 模型 id（Magpie 自动写入；Magpie 模型 id 形如 `deepseek/deepseek-flash`）；`connect()` 写入 `model.provider/baseURL/apiKey` 与 `attention.judge.*`、`attention.prepare.*`（Hozo Settings→Model 的 per-stage 覆盖），让两阶段都使用 Magpie 网关。
- `provider`：`deepseek/*` 模型保留 `provider=deepseek`（保留 Hozo 的 thinking/reasoningEffort 字段）；其他模型用 `openai` 走 Magpie 的 OpenAI 兼容 Chat 网关。**其他 provider 的实际调用尚未在运行中的 Magpie 上验证**。
- API key 使用 `gateway.key`（Magpie 分配给 Hozo 的 key），绝不写真实上游供应商 key。
- Magpie Agents 每行只有一个模型选择器：首版 Judge 与 Prepare 共用所选模型；不支持分别选型。Hozo 读取模型配置需要重启 Hozo daemon/CLI（`notice` 提示）。

## 本机真实验证（Magpie 0.1.8185，2027-01-02）

- `magpie plugin add ./integrations/magpie-hozo-agent` 安装本地插件；`magpie ls` 显示 Hozo 行（验证时配置/hook 为 `~/.hozo/hozo.config.json`）。
- **关键修复**：纯 Agent 插件不能同时声明 `main`/`exports` 作为 OpenCode 入口。此前 `package.json` 有 `"main": "./agent.js"`，Magpie 把它当 OpenCode 插件加载，导致 `connect()` 收到错误参数并报 `Magpie did not provide a model id for Hozo`；移除 `main` 后插件宿主正常加载。
- `magpie hozo deepseek/deepseek-flash`：写入 `model.name=deepseek/deepseek-flash`、`provider=deepseek`、`baseURL=http://127.0.0.1:3425/v1`、`apiKey=magpie-hozo`（长度 11）；`attention.judge` 与 `attention.prepare` 同值。`magpie hozo` 显示 `magpie/deepseek/deepseek-flash`（Magpie 的展示前缀）。
- `magpie hozo disconnect` 恢复原配置；SHA-256 与连接前备份一致（`03B809FA3541...`）；重复 connect/disconnect 也恢复一致。
- 经该配置的 Hozo 模型层真实 smoke（Judge/Prepare `--live`）返回 OK，详见 [Magpie 网关指南](../../docs/MAGPIE-GATEWAY.md)。这不是完整 Hozo daemon 的来源/回执链路验收。
- **本机环境限制**：Magpie 0.1.8185 首次尝试下载 Bun 1.5.0 时 GitHub 下载超时；本次 CLI/插件宿主用 `MAGPIE_BUN` 指向已有缓存 Bun 1.4.5 完成。其他环境应让 Magpie 正常准备其要求的 Bun。

## 本地安装/试用（需真实 Magpie）

```sh
# 在 Magpie 文档所述的 CLI 中（以实际安装版本为准）：
magpie plugin add ./integrations/magpie-hozo-agent
magpie ls
magpie hozo deepseek/deepseek-flash
magpie hozo disconnect
```

- 官方插件约定参考：https://usemagpie.ai/docs/zh/plugins （Agent 插件与发布/上架一节；`agent` + `connect({gateway, model})`，纯 Agent 插件只在 `package.json` 声明 `magpie.agent`）。
- 本机 Magpie 0.1.8185 的真实验证使用 CLI；UI Agents 页点击选择和插件市场安装未验收。GitHub 仓库已添加 `magpie-plugin` topic；未发布 npm。

## 发布准备（源码与 topic 已公开；npm 未发布）

- **大仓文件夹发现**：官方文档明确，插件在大仓库子目录时，需在**仓库根目录**放 `magpie-plugin.json` 写明文件夹（本仓库已添加 `{"path":"integrations/magpie-hozo-agent"}`）；该文件夹插件还必须发布到 npm，且 `package.json` 的 `repository` 指向本仓库，才会在 Magpie 插件页显示（无法从 GitHub 只安装一个文件夹）。
- 本插件 `package.json` 已写 `repository.url=https://github.com/JankinLee/hozo.git`、`repository.directory=integrations/magpie-hozo-agent`、`keywords` 含 `magpie-plugin`/`magpie-agent`、`license=Apache-2.0` 并带 `LICENSE` 文件。
- 本地 `npm pack` 验证：`magpie-agent-hozo-0.1.0.tgz`（7259 bytes），含 `LICENSE`、`agent.js`、`package.json`、`README.md`（移除 `main` 后仍可打包；需在提交后重新 pack 确认最终包）。
- **尚未做**：发布 npm（本机 `npm whoami` 返回 ENEEDAUTH，需先登录 npm）；在运行中的 Magpie 中从插件页/Agents UI 点击安装或选择。源码与 `magpie-plugin` topic 已公开；官方 GitHub 插件展示会标注为非官方/社区提交，不代表 Magpie 审核或认证。大仓子目录插件仍需 npm 发布 + repository 指向本仓库才会显示，因此当前不声称插件页可发现/可安装。

## 边界

- 不写 Hozo 的 Frame、账本、注意力事件、回执或来源配置；不提供 MCP tools；不成为 Hozo 的 Source。
- 不绕过 Magpie 的备份/恢复机制；Hozo 用户原有设置保留由 Magpie 的按键恢复行为负责（插件只返回需要写的 key 路径）。
- 不声称已上架/已发布；真实 Hozo 调用已验证到 Hozo 模型层（见网关指南），来源/回执链路不属于插件。
