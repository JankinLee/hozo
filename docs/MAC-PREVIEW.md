# Hozo macOS Developer Preview（CLI + 本地 Web）

> 状态：**开发者预览（developer preview）**。GitHub-hosted macOS 15 arm64 CI 已通过全量顺序测试、真实 Chrome DOM 测试与 CLI/Web 首跑 smoke；尚未在干净真实 Mac 上完成人工端到端首跑验收，真实 Mac 上的 Keychain 验证、Electron mac GUI、签名/公证未完成。不要把它当作稳定 Mac 支持或正式 Release。

## 适用范围

- 适用于 macOS arm64（Apple Silicon），要求本机有 **Node.js 22+**。
- 提供 **CLI + 本地 Web UI**，不包含 Electron 桌面壳（Tray/菜单栏/登录项/自动更新/签名版 GUI 尚未移植）。
- 模型 key 推荐使用 **环境变量 / 用户 `.env`**（`DEEPSEEK_API_KEY`）；不使用 Windows DPAPI。macOS Keychain 后端（通过 `/usr/bin/security -i` 标准输入写入并读回校验，配置中为 `keychain:` 引用）已实现，但目前只经过注入 `security` runner 的单元测试，尚未在真实 Mac 上验证；若 Keychain 不可用或系统拒绝访问，Settings → Model 的保存/迁移会 fail closed 并提示改用 env key。
- 这个预览没有经过 PowerShell；不依赖任何 Windows 脚本。

## 安装与首跑（干净 Mac）

1. 安装 Node.js 22+（例如从 nodejs.org 或 Homebrew）。确认：`node --version`。
2. 解压预览包（`Hozo-<version>-preview-mac-arm64.tar.gz`），进入目录。
3. 准备模型环境变量（不要把真实 key 提交到仓库）：
   ```sh
   export DEEPSEEK_API_KEY='你的 DeepSeek API Key'
   # 可选：HOZO_HOME 默认使用 ~/.hozo
   ```
   也可以把 `DEEPSEEK_API_KEY=...` 写入 `~/.hozo/.env`（预览启动器默认 `HOZO_HOME=$HOME/.hozo`；如自定义 HOZO_HOME，则放在该目录 `.env`）。
4. 启动：`bin/hozo start --no-open`（去掉 `--no-open` 会自动打开默认浏览器）。命令会打印本地 URL，例如 `hozo: http://127.0.0.1:<port>/`。
5. 首次打开时 Frame 尚未定义：在页面或通过本地 API 选择「通用 Frame（推荐）」（`POST /api/frame/init {preset:'general'}`，需要页面里的本地 token）；模型就绪 + 保存 general 后，`/api/status.modelReadiness.ready` 才为 true。模型未就绪时非阻塞源事件只暂存，阻塞审批/提问留在来源原生界面。
6. 连接来源（Claude Code hooks / Codex transcript+共享 app-server / DSH 插件）与各平台相同；macOS 的 Claude hooks 安装写入 `CLAUDE_CONFIG_DIR`（或 `~/.claude/settings.json`）——预览阶段写回能力保持默认关闭，按 USER-GUIDE 显式 opt-in。
7. 退出：在终端按 `Ctrl+C`（或发送 `SIGTERM`）；CLI 会调用 daemon 关闭、写 `running:false` 心跳并退出。不要直接杀进程；若异常退出，检查 `~/.hozo/attention/workspace/state/daemon.json` 与残留 `node` 进程。

## 已知限制（必须先读）

- **已在 GitHub Actions macOS CI 真实运行**：`verify-macos-arm64`（run [53197866623](https://github.com/JankinLee/hozo/actions/runs/53197866623)，commit `5bd7a94`）在 `macos-15` arm64 runner、Node 22、真实 Chrome 上通过 audit、TypeScript、全量顺序测试（1256 tests / 1238 pass / 0 fail / 18 skipped）与 CLI/HTTP 首跑 smoke（`platform=darwin arch=arm64 modelReadiness=ready graceful=true`）；真实 Chrome DOM 测试未被跳过。**这不等于干净真实 Mac 上的人工端到端首跑验收**；真机人工首跑、Electron mac GUI、Keychain、签名/公证仍待完成。
- macOS 上普通 PermissionRequest 的 hook、Claude/Codex 真实 host E2E 等仍与本仓库其他平台文档保持一致；未在 Mac 上单独验证的路径不会宣称已通过。
- `DEEPSEEK_API_KEY` 只应来自环境变量/本地 `.env`；不要写入仓库或共享日志。预览包的 SHA-256 由发布附件 `SHA256SUMS-macos.txt` 提供，并在上传前通过 `shasum -a 256 -c` 校验。
- 尚未提供 Homebrew Cask、DMG、Electron GUI、自动更新或公证；真实 Mac 上的 Keychain 验证也仍待完成。如需要稳定 Mac 版，等待后续 G2 交付记录。

## 故障与诊断

- 启动后访问 `http://127.0.0.1:<port>/api/status` 检查 `modelReadiness` 与 `frame`（本地 token 在页面 meta 中，UI 请求需要 `x-hozo-token`）。
- 若 `modelReadiness.judge/prepare.key` 为 false：检查 `DEEPSEEK_API_KEY` 是否在启动进程环境/`~/.hozo/.env` 中；若使用保存的 key，检查 macOS Keychain 是否可用并允许 `security` 访问该条目。预览不保证 Keychain 已验证可用。
- 若 `ready` 为 false 且 reason 是 first-run frame：先保存 general Frame。
- 退出后若 `daemon.json` 仍 `running:true`，说明进程被强制终止；确认没有残留 `node .../attention.cjs start` 进程后再启动。

## 反馈

- 预览阶段请通过公开 issue 报告：macOS 版本、arm64、Node 版本、执行步骤、期望/实际结果、是否 Chrome DOM 测试或 CLI smoke 失败（不要附真实 key 或私人 ledger 内容）。
