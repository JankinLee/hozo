# Hozo macOS Developer Preview（CLI + 本地 Web）

> 状态：**开发者预览（developer preview）**。v1.1.0 公开发布的是 macOS arm64 **CLI + 本地 Web** 预览包，Windows 仍是主桌面平台。仓库 main 另有未发布的 macOS arm64 Electron alpha 构建路径：macOS CI 可生成 ad-hoc 签名的 `Hozo.app`/zip，并以打包后的应用完成自动 `--smoke`。尚未完成干净真实 Mac 上的人工端到端首跑与交互式 GUI/CUA、真实 Mac Keychain 验证、Developer ID 签名/公证，也没有公开的 Mac Electron 下载。不要把它当作稳定 Mac 支持或正式 Release。

## 适用范围

- 适用于 macOS arm64（Apple Silicon），要求本机有 **Node.js 22+**。
- v1.1.0 预览包只提供 **CLI + 本地 Web UI**，不包含 Electron 桌面壳；仓库 main 的 Electron alpha 构建路径见下文，尚未公开发布。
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

## Electron alpha（仅在仓库 main，未发布）

仓库 main 提供 macOS arm64 Electron 的构建与 CI 冒烟路径，供后续 alpha 准备；它不是已发布的下载，也不是受支持的稳定 Mac 应用。

- 要求：macOS arm64、Node.js 22+、pnpm 12，以及 Xcode Command Line Tools（`codesign`、`ditto`、`unzip`）。
- 构建与冒烟：
  ```sh
  pnpm install --frozen-lockfile
  pnpm package:mac-alpha
  pnpm smoke:electron-mac
  ```
  产物在 `release/mac-alpha/mac-arm64/Hozo.app`、`release/Hozo-<version>-mac-arm64-alpha.zip` 与 `release/SHA256SUMS-mac-alpha.txt`（均在本地/CI，不提交到仓库）。
- 打包脚本会暂存同一份打包后的 daemon 与 Electron main/helper 到 `Hozo.app`，使用 `build/icon.icns`，执行 ad-hoc 签名 `codesign --force --deep --sign -`、校验签名、压缩 zip 并计算 SHA-256。CI 另检查 `CFBundleIdentifier`、应用资源、ad-hoc 签名与校验和，再运行打包后的应用。
- 已实现的 Mac 壳适配：标准应用菜单（app/edit/view/window roles）、原生登录项参数（只传 `openAtLogin`，不传 Windows 的 `path/args`）、Template 菜单栏托盘图标（16×16 / @2x），以及 POSIX 进程组形式的 daemon 强制重启/停止。菜单、托盘与登录项的交互流程不在 `--smoke` 覆盖内，仍需真机人工验证。
- 自动验证证据：macOS CI run [53218753798](https://github.com/JankinLee/hozo/actions/runs/53218753798)，commit `b327954`，`macos-15` arm64。全量顺序测试 1267 tests / 1247 pass / 0 fail / 20 skipped（真实 Chrome DOM 测试未跳过）；CLI/Web 首跑 smoke 输出 `FIRST_RUN_SMOKE_OK platform=darwin arch=arm64 ... modelReadiness=ready graceful=true`。打包产出 `Hozo-1.1.0-mac-arm64-alpha.zip`（138,484,231 bytes，SHA-256 `2d066e9fe41a54c7c61362074da2908fbff2024a5d0adad1f03e6bde61f4bc4b`）；`codesign` 报告 `Identifier=app.hozo.attention`、`Signature=adhoc`，校验和验证 `OK`；打包后的 Electron smoke 输出 `ELECTRON_MAC_SMOKE_OK ... size=1024x656 daemonStopped=true signing=ad-hoc`，并确认从应用内的 `attention.cjs` 启动 daemon、使用隔离 HOME/Hozo 数据且未触碰真实用户 hook。
- 边界：ad-hoc 签名**不是** Developer ID 签名，也没有公证；这样的应用不能作为正常分发包通过 Gatekeeper。`--smoke` 是自动冒烟（真实 Electron 窗口加载、截图、干净退出），**不是**真人交互验收；托盘、登录项、通知权限、Keychain 授权提示、真实 Mac 上的来源写回和 CUA 产品验收仍未验证。当前没有公开的 Mac Electron alpha 下载、DMG、Homebrew Cask 或自动更新。

## 已知限制（必须先读）

- **已在 GitHub Actions macOS CI 真实运行**：`verify-macos-arm64`（run [53218753798](https://github.com/JankinLee/hozo/actions/runs/53218753798)，commit `b327954`）在 `macos-15` arm64 runner、Node 22、真实 Chrome 上通过 audit、TypeScript、全量顺序测试（1267 tests / 1247 pass / 0 fail / 20 skipped）与 CLI/HTTP 首跑 smoke；真实 Chrome DOM 测试未被跳过。该 run 还完成了打包后的 Electron 自动冒烟，详见上一节。**这不等于干净真实 Mac 上的人工端到端首跑或交互式 GUI 验收**；真机人工首跑、真实 Mac Keychain、托盘/登录项、Developer ID 签名/公证仍待完成。
- macOS 上普通 PermissionRequest 的 hook、Claude/Codex 真实 host E2E 等仍与本仓库其他平台文档保持一致；未在 Mac 上单独验证的路径不会宣称已通过。
- `DEEPSEEK_API_KEY` 只应来自环境变量/本地 `.env`；不要写入仓库或共享日志。预览包的 SHA-256 由发布附件 `SHA256SUMS-macos.txt` 提供，并在上传前通过 `shasum -a 256 -c` 校验。
- 尚无公开发布的 Mac Electron 下载、Homebrew Cask、DMG、自动更新或公证；真实 Mac 上的交互式 GUI、Keychain 与来源写回验证也仍待完成。如需要稳定 Mac 版，等待后续 G2 交付记录。

## 故障与诊断

- 启动后访问 `http://127.0.0.1:<port>/api/status` 检查 `modelReadiness` 与 `frame`（本地 token 在页面 meta 中，UI 请求需要 `x-hozo-token`）。
- 若 `modelReadiness.judge/prepare.key` 为 false：检查 `DEEPSEEK_API_KEY` 是否在启动进程环境/`~/.hozo/.env` 中；若使用保存的 key，检查 macOS Keychain 是否可用并允许 `security` 访问该条目。预览不保证 Keychain 已验证可用。
- 若 `ready` 为 false 且 reason 是 first-run frame：先保存 general Frame。
- 退出后若 `daemon.json` 仍 `running:true`，说明进程被强制终止；确认没有残留 `node .../attention.cjs start` 进程后再启动。

## 反馈

- 预览阶段请通过 [macOS 首跑反馈表单](https://github.com/JankinLee/hozo/issues/new?template=macos_first_run.yml) 记录一次真实尝试：macOS 版本/Apple Silicon、Node 版本、运行的是 v1.1.0 CLI/Web 预览还是 main 的 Electron alpha、模型 key 来源（env/.env/实验性 Keychain）、完成的步骤、期望/实际结果，以及是否看到来源回执或明确未确认。表单是自愿公开反馈（无遥测），不是测试/CI 的替代；请移除真实 key、token、个人路径、私人 ledger/截图与会话原文。
- 若想贡献新的来源或 companion bridge，请使用 [来源适配器/集成提案表单](https://github.com/JankinLee/hozo/issues/new?template=source_adapter_proposal.yml)，说明宿主接口、能力、授权边界、数据范围与回执/失败语义。
