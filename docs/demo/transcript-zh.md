# 演示旁白文字稿（中文）

时长约 2 分 13 秒。画面来自 2027-01-02 的真实运行：Claude Code 2.1.283、Hozo 1.1.0 daemon/Web UI、Magpie 0.1.8185（deepseek/deepseek-flash）、真实 Chrome UI 点击与 Hozo ledger 回执。

1. Magpie 路由模型，Hozo 路由注意力。这是一次真实的权限请求：Claude Code 发起，Hozo 通过 Magpie 上的真实模型完成判断，在 Hozo Web 界面由用户决定，并记录真实的来源回执。
2. Claude Code 2.1.283 想要运行一条 Bash 命令：创建一个目录并输出一个标记。Hozo 的 PermissionRequest 钩子截获了这个许可提示，所以 Claude 会先停下来等待。
3. Hozo 把请求交给 LLM Judge 判断，模型调用经由 Magpie。Hozo 有意不接收原始工具参数，所以 Judge 只能看到工具名 Bash。它指出命令和影响范围未知，不能自动批准，也因为没有 source_return 授权而无法自行回源取回命令，只能把决定呈现给用户。
4. 这是真实的 Hozo 卡片：它列出已知依据、缺失信息、推荐下一步，以及两个明确选项：允许一次或拒绝。Hozo 不展示原始 shell 命令，也不替用户做批准决定。
5. 在真实的 Hozo Web 界面中，用户点击允许一次。Hozo 回复 Claude 钩子，记录已提交的决议，然后让 Agent 继续执行。
6. Claude 以退出码 0 结束，输出 HOZO_DEMO_OK。Hozo 账本把决议记录为成功，回执来源是 Claude，结果是 allowed-once。
7. Magpie 只负责模型路由。判断、界面、账本和来源回执都由 Hozo 自己完成。视频中的浏览器点击是脚本自动执行的，不是真人可用性测试；这也不等于 Mac 桌面验收或社区使用证据。
8. 可复现的脚本、截图和证据都在 docs/demo。Hozo 1.1.0 已作为公开预览发布。Magpie 路由模型，Hozo 路由注意力。
