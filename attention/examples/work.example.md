# Work Frame — example

> 模板，不含真实个人信息。复制到 `attention/frames/work.md` 后按需修改。
> `defaultsAccepted` 用来标记"这条默认值我接受"，避免空白表单。

```yaml
domain: work
version: 1
status: draft
owner: ⟨你⟩
asOf: 2026-01-01
reviewDue: 2026-01-08

todo: []

# 人写：一句话 + 可证伪的完成判据。其余由系统维护。
goal:
  - id: g1
    text: "⟨你的第一个目标⟩"
    doneWhen: "⟨什么算完成，可被程序或人验证⟩"
    resources:
      repo: "/path/to/repo"
      paths: ["README.md"]
      decisions: []

dimensions:
  origin:  [external, self, sentinel]
  cadence: [adhoc, daily, weekly, monthly]

inScope:
  - { id: decide,   text: "需要我拍板、我不拍就会停住的事" }
  - { id: deadline, text: "有硬截止、错过不可逆的事" }
  - { id: signal,   text: "会改变 48h 内计划的信号" }
  - { id: outcome,  text: "我明确订阅的结果" }

outOfScope:
  - "纯通知：已发生、无需动作"
  - "群聊里没有 @ 我 的讨论"

deferred:
  - { id: d1, text: "⟨延后项⟩", until: "⟨解除条件⟩" }

never:
  - "未 @ 我 的群消息"
  - "⟨你永远不想被打扰的类别⟩"

notManaged:
  - "⟨不接进来的来源⟩"

# 供给：只算窗口 / 可用性，不产生请求
supply:
  windowsFrom: [self_declared]
  activityFrom: [git]

oracle:
  checks:
    - "它改变了我接下来 24h 的某个决定"
  doesNotMeasure:
    - "它是否紧急（那是请求方说的）"

windows:
  - { id: w1, start: "09:30", end: "11:00", depth: deep,   days: [mon, tue, wed, thu, fri] }
  - { id: w2, start: "15:00", end: "16:30", depth: deep,   days: [mon, tue, wed, thu, fri] }

budget:
  deepPerDay: 4
  glancePerDay: 12
  interruptionsPerHour: 2

quiet:
  - { start: "22:00", end: "08:30", days: [all] }

priorityRules:
  - { class: deadline, minPriority: 2 }
  - { class: decide,   minPriority: 2 }
  - { class: signal,   minPriority: 1 }
  - { class: outcome,  minPriority: 0 }

sentinels:
  - id: debt
    watch: ledger
    when: "deferred 中位年龄 > 3d"
    emit: { class: signal, priority: 1, origin: sentinel }

delegation:
  mayDecide: ["outcome 类：只记录"]
  mustAsk: ["任何不可逆动作"]
  never: ["修改本帧"]

review:
  cadence: weekly
  when: "fri 16:30"
  items: ["帧漂移", "债务清理"]

reCutTriggers:
  - "某条 inScope 连续被延后 5 次"
  - "reviewDue 过期 3 天"

# 显式接受过的默认值（未列出的字段会在 lint 时提示）
defaultsAccepted:
  - windows
  - budget
  - quiet
  - priorityRules
```
