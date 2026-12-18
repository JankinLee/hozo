# attention/

> 注意力管理的本地工作区（分配 / 转化 / 优化）。规范见 [docs/ATTENTION-CHARTER.md](../docs/ATTENTION-CHARTER.md)。
> 一句话：**帧定义"什么算事"，源定义"事从哪来"，策略定义"一次能花多少"。**

---

## 1. 数据政策：什么进库，什么不进库

| 路径 | 进库 | 原因 |
|---|---|---|
| `attention/README.md` | ✅ | 规范与用法 |
| `attention/examples/*.example.md` | ✅ | 模板，无个人数据 |
| `attention/frames/*.md` | ❌ | 你的注意力边界 = 用户数据 |
| `attention/packs/` | ❌ | 由你的账本派生 |
| `attention/ledger.jsonl` | ❌ | 行为记录 |
| `attention/workspace/` | ❌ | 临时 / 工作 / 交付产物 |
| `attention/.cache/` | ❌ | 临时 |

**整目录默认忽略**：`.gitignore` 用 `attention/*` 排除，只放行 `README.md` 与 `examples/`。

**理由**：Magpie 式的本地优先。**框架可以开源，数据只留在本地。**
需要历史版本？用私有仓或本地 append-only 归档，不上传。

---

## 2. 布局

```
attention/
  frames/<domain>.md          # 你的帧，按域存放（本地，gitignored）
  examples/work.example.md    # 模板（进库）
  packs/                      # 派生上下文包（本地）
  workspace/                  # tmp / work / out：唯一可写区（本地）
  ledger.jsonl                # 注意力账本（本地）
  .cache/                     # 临时（本地）
```

---

## 3. 帧的三种字段

| 类型 | 例子 | 谁写 | 机制 |
|---|---|---|---|
| **规则** | `never` / `outOfScope` / `windows` / `budget` | 人 | 默认值 + 候选 + lint |
| **半结构** | `deferred` / `review` / `sentinels` | 人 | 模板 + 建议 |
| **动态** | `goal.state` / `progress` / `openQuestions` | 系统 | 补全（completion） |

---

## 4. 默认与补全（而不是空白表单）

1. **Bootstrap**：首次运行从可观测信号生成草稿——git repo、最近 commit、日历、历史 decisions；只问 5 个问题，不要求填完整张表。
2. **defaultsAccepted**：显式记录"我接受这条默认值"。未接受且未编辑的字段在 lint 时被标出，而不是永远悬空。
3. **suggest**：系统周期性提议 diff——
   - 某条 `inScope` 连续延后 5 次 → 提议移入 `deferred`；
   - 某条 `never` 被后悔 → 提议移除；
   - `g1.doneWhen` 已被满足（ledger / 测试）→ 提议 `state: done`；
   - 出现新 repo → 提议新增 goal。
4. **每个提议是一条 `decide`**（`origin=self`）。接受才落盘；拒绝也记录，供校准。
5. **goal 的人写部分只有 `text` 与 `doneWhen`**；`state / progress / openQuestions` 由系统维护。这就是 goal 的"动态更新"。

---

## 5. 本地命令（规划）

```bash
pnpm attention frame show
pnpm attention frame suggest
pnpm attention frame accept <proposal-id>
pnpm attention ledger tail
```

---

## 6. 不做什么

- 不上传、不遥测、不云同步。
- 不自动修改帧：模型只能提议 diff。
- 不把 pack 当真相：pack 可随时从指针重建。
