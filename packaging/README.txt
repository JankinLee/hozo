Hozo 1.1.0 — portable (Windows x64)

运行：
  双击 Hozo.exe
  如果从带有 ELECTRON_RUN_AS_NODE 的终端启动，用 Hozo.cmd
  首次运行会在 %USERPROFILE%\.hozo\attention\ 生成最小帧，并在应用里显示 Set up your frame；填目标 / 完成判据 / never 保存。
  在 Sources 面板点 Enable 接入检测到的源；自定义源用 Add source（可勾选 backfill）。
  Domains：按 %USERPROFILE%\.hozo\attention\frames\<domain>.md 存放，应用 Domain 面板切换。
  详细操作见 USER-GUIDE.md。
  关闭窗口会留在托盘；托盘菜单可退出或设置 Start at login。
  模型 key 放在 %USERPROFILE%\.hozo\.env（DEEPSEEK_API_KEY=...）。缺少 key、mock 或任一阶段未配置时，A_attn 不启用，请求会直接交给你。

安装（可选）：
  右键 Install-Hozo.ps1 -> 使用 PowerShell 运行
  会复制到 %LOCALAPPDATA%\Hozo 并在桌面创建快捷方式。
  可自定义：Install-Hozo.ps1 -Destination D:\Apps\Hozo -NoShortcut

卸载：
  NSIS 卸载器：选项页 checkbox「Also delete Hozo history data」勾选才删除 %USERPROFILE%\.hozo；
  默认不勾选 = 保留（没有阻塞弹窗）。静默 /S 保留并写 %TEMP%\Hozo-uninstall.log；
  确需静默删除时显式 /S /DELETE_DATA。
  便携 Uninstall-Hozo.ps1：不弹窗/不阻塞，默认保留并打印数据目录；
  删除必须显式 Uninstall-Hozo.ps1 -DeleteData（-NoPrompt 仅为兼容旧调用保留）。
  删除范围：%USERPROFILE%\.hozo 下的帧、历史 ledger、源设置与 .env API key；不可恢复。
  已保留的数据可稍后手动删除 %USERPROFILE%\.hozo。

诊断：
  应用右上角 Diagnostics 导出日志与配置（路径脱敏）。

数据：
  全部本地；无遥测、无云同步。
