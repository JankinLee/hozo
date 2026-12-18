# Work Frame — example

> 模板，不含真实个人信息。复制到 `attention/frames/work.md` 后按需修改。
> `⟨…⟩` 是需要替换的占位符；YAML 中 `#` 开头的内容只是注释，不会作为配置读取。
> 激活前请保留非空的 `goal`、`never`、`windows`、`priorityRules` 和完整的 `budget`，清空 `todo`，并把 `status` 改为 `active`。
> `defaultsAccepted` 用来标记“这条默认值我接受”，避免空白表单。

```yaml
# 所属域：多域各有独立帧；来源和 ledger 仍共享。
domain: work
# 契约版本；通过应用保存时会自动递增。
version: 1
# draft 只作为草稿；填完并改为 active 后才会被 Hozo 加载。
status: draft
# 负责人、基准日期和建议复核日期（元数据；reviewDue 过期会提示复核）。
owner: ⟨你⟩
asOf: 2026-01-01
reviewDue: 2026-01-08

# 激活前必须清空；需要先解决的问题写在这里。
todo: []

# 目标：至少一条；text 说明目的，doneWhen 写可被程序或人验证的完成判据。
# 其余动态字段（进度、状态等）由系统维护。
goal:
  - id: g1
    text: "⟨你的第一个目标⟩"
    doneWhen: "⟨什么算完成，可被程序或人验证⟩"
    # 可选的上下文线索，帮助判断和预备找到相关仓库、文件和历史决定。
    resources:
      repo: "/path/to/repo"
      paths: ["README.md"]
      decisions: []

# 分类维度（模板约定）：描述请求的来源类型与节奏；路由仍以 scope 和 priorityRules 为准。
dimensions:
  origin:  [external, self, sentinel]
  cadence: [adhoc, daily, weekly, monthly]

# 进入注意力范围的四类事；id 对应 priorityRules.class。
inScope:
  - { id: decide,   text: "需要我拍板、我不拍就会停住的事" }
  - { id: deadline, text: "有硬截止、错过不可逆的事" }
  - { id: signal,   text: "会改变 48h 内计划的信号" }
  - { id: outcome,  text: "我明确订阅的结果" }

# 不值得占用注意力、但仍可知道和记录的类别；不是硬禁止。
outOfScope:
  - "纯通知：已发生、无需动作"
  - "群聊里没有 @ 我 的讨论"

# 你主动延后的项及解除条件（模板字段；实际延后动作仍由界面写入 ledger）。
deferred:
  - { id: d1, text: "⟨延后项⟩", until: "⟨解除条件⟩" }

# 硬边界：命中后不交付，urgent 也不能越过；仍会在 ledger 留一条记录。
never:
  - "未 @ 我 的群消息"
  - "⟨你永远不想被打扰的类别⟩"

# 设计边界：根本不接进来的来源或域；实际是否接入仍由 Sources 配置决定。
notManaged:
  - "⟨不接进来的来源⟩"

# 供给声明：只用于推导窗口和可用性，不产生请求。
supply:
  windowsFrom: [self_declared]   # 窗口来源：人工声明 / 日历 / 推断
  activityFrom: [git]            # 活动信号来源

# 判定切分是否有效的标准（oracle）：Judge / Prepare 会参考它。
oracle:
  checks:
    - "它改变了我接下来 24h 的某个决定"
  doesNotMeasure:
    - "它是否紧急（那是请求方说的）"

# 实际投放窗口：使用本地时间 HH:MM，且 start 必须早于 end。
# depth: deep / medium 为深读，glance 为速览；days 用 mon..sun 或 all。
# 窗口只安排投放时间，不产生请求。
windows:
  - { id: w1, start: "09:30", end: "11:00", depth: deep,   days: [mon, tue, wed, thu, fri] }
  - { id: w2, start: "15:00", end: "16:30", depth: deep,   days: [mon, tue, wed, thu, fri] }

# 预算硬上限：每天 deep / glance 的条数，以及每小时打断次数；0 表示不允许。
budget:
  deepPerDay: 4
  glancePerDay: 12
  interruptionsPerHour: 2

# 静默时段：期间普通请求先延后；urgent 可越过普通窗口和静默，但不能越过 never。
quiet:
  - { start: "22:00", end: "08:30", days: [all] }

# 每类请求的最低优先级门槛（0–3）；低于门槛默认延后，reserve 可临时提升。
priorityRules:
  - { class: deadline, minPriority: 2 }
  - { class: decide,   minPriority: 2 }
  - { class: signal,   minPriority: 1 }
  - { class: outcome,  minPriority: 0 }

# 哨兵定义（半结构模板）：条件满足时发出内部信号。
# 当前运行时只内置 debt / asset-review，不读取这里自定义的条目。
sentinels:
  - id: debt
    watch: ledger
    when: "deferred 中位年龄 > 3d"
    emit: { class: signal, priority: 1, origin: sentinel }

# 委派边界说明（模板字段）；真正的动作授权由 autonomy 与 actionGrants 决定。
delegation:
  mayDecide: ["outcome 类：只记录"]
  mustAsk: ["任何不可逆动作"]
  never: ["修改本帧"]

# 复核计划（模板字段）；reviewDue 用于界面和报告中的到期提示。
review:
  cadence: weekly
  when: "fri 16:30"
  items: ["帧漂移", "债务清理"]

# 建议重新切分本帧的触发条件；系统只提示，不会自动修改帧。
reCutTriggers:
  - "某条 inScope 连续被延后 5 次"
  - "reviewDue 过期 3 天"

# 显式接受过的默认值；未列出的字段会在 lint 时提示。
defaultsAccepted:
  - windows
  - budget
  - quiet
  - priorityRules
```
