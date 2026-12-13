# dsh-frugal · 节俭纪律

<p align="center">
  <img src="icon.svg" width="96" height="96" alt="dsh-frugal icon">
</p>

<p align="center">
  给 <a href="https://github.com/deepseek-ai">DeepSeek Harness</a> 的成本纪律插件：
  <b>把“省 token”变成每轮生效的规则，把大输出挡在上下文之外。</b>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="#english">English</a>
</p>

---

## 它解决什么

同一个会话里继续做新任务，每一步都在为旧历史付费；把整段终端输出、整页截图、整份导出文件灌进对话，又会让后续每一步都更贵。

`dsh-frugal` 做两件事：

1. **行为层**：把十二条降本规则写进系统提示，逐条可勾选。
2. **数据层**：超长工具输出按行折叠（保留头尾与错误行），重复输出在窗口内去重，原文落盘可随时取回。

两条都不调用模型，折叠是确定性的，规则是静态文本（不破坏前缀缓存）。

## 功能

- **十二条可勾选规则**：新任务开新会话、批量执行、回答简短但证据完整、保住前缀缓存、工具面瘦身、按任务选模型、谷时跑批量、大文件只给结论、会话卫生、定期复盘、关键结论给证据、长任务优先新会话（后两条默认关）。
- **行级折叠**：超过阈值时保留开头 N 行、结尾 M 行，并从中间捞出错误行（`error/failed/panic/timeout/warn` 等）；单行超长（压缩 JSON、base64）时退回字符截断。
- **原文落盘**：每次折叠把全文写到 `$DSH_HOME/thrift-spill/`，折叠标记里给出绝对路径，模型用 `read` 的 `offset`/`limit` 按行取回。
- **重复去重**：同一会话内、窗口内输出完全相同，且前一份仍完整时，替换为一条引用（默认**关闭**，需要时在设置页打开）。
- **收益落盘**：折叠/去重次数与省下的字符累计写入 `$DSH_HOME/frugal-stats.json`，重启不清零。
- **四个档位**：`off` / `lean` / `task` / `strict`。`task` 以完成度和准确度优先：折叠阈值强制 ≥20000、保留 80/30 行、关去重、忽略字数预算、不注入“回答短”规则。
- **设置页**：`设置 → 节俭纪律（省 Token）`，逐条开关规则、调折叠参数与去重窗口、设回答字数上限；「保守模式」按钮一键关去重并把阈值提到 20000。
- **与「用量明细」联动**：设置页读取 `dsh-token-ledger` 的今日花费、缓存命中、最贵一步，与折叠收益并排展示；未安装时优雅降级。
- **`/frugal` 命令**：查看状态、切换档位、设置本会话回答预算。

## 安装

Desktop：把本目录放进任意位置，在插件管理里添加这个目录，或执行：

```sh
dsh plugin --profile <profile> add /path/to/dsh-frugal
```

安装后需要刷新一次页面，设置页与新的 Client bundle 才会加载。

也可以直接从 GitHub 安装：

```sh
dsh plugin --profile <profile> add github:LohriX/dsh-frugal
```

## 使用

```
/frugal                    查看当前档位、已启用规则、折叠/去重累计
/frugal off                关闭本会话的规则注入（折叠仍按设置执行）
/frugal lean               默认
/frugal task               任务模式：完成度与准确度优先
/frugal strict             更严格：每轮只做必要动作，汇报≤5行
/frugal budget 300         本会话回答控制在 300 字以内
/frugal reset              清除本会话的临时设置
```

规则开关、折叠参数、去重窗口都在**设置页**里改；保存经 `configEditor` 写回本插件行并重载。

## 规则清单

| id | 规则 | 说明 |
|---|---|---|
| `session` | 新任务开新会话 | 旧上下文只在相关时才有价值 |
| `batch` | 能合并就合并 | 多步一次执行，跑完再汇报 |
| `output` | 回答简短但证据完整 | 先给结论、控制长度；关键代码、diff 和报错完整给出 |
| `cache` | 保住前缀缓存 | 别频繁换模型/预设/工具集，提示里别放时间戳 |
| `schema` | 工具面瘦身 | 工具 schema 每轮计费，MCP 按需启停 |
| `routing` | 按任务选模型 | 常规 flash、难才 pro、子代理用便宜模型 |
| `offpeak` | 谷时跑批量 | 不急的批量任务排到空闲时段 |
| `bigfile` | 大文件只给结论 | 脚本统计与抽取，能文本提取就别截图 |
| `hygiene` | 会话卫生 | 交付完 /clear，长会话 /compact，旧会话归档 |
| `review` | 定期复盘 | 用「用量明细」看最贵的几步 |
| `evidence` | 关键结论给证据 | 涉及代码/文件/日志的结论附 路径:行号 或命令输出（默认关） |
| `fresh` | 长任务优先新会话 | 交付完或上下文变长时建议 /clear，不要靠折叠硬撑（默认关） |

## 配置（`cordis.patch.yml` 的 `frugal` 行）

| 字段 | 默认 | 说明 |
|---|---|---|
| `mode` | `lean` | `off` / `lean` / `task` / `strict` |
| `language` | `zh` | 注入规则的文案语言 |
| `answerBudgetChars` | `0` | 回答字数上限，`0` 不限制 |
| `rules` | 除 `evidence`/`fresh` 外都是 `true` | 每条规则一个布尔值，见上表 id |
| `folding.enabled` | `true` | 是否折叠超长工具输出 |
| `folding.maxToolChars` | `12000` | 超过多少字符折叠；`0` 时回落到默认值 |
| `folding.headLines` | `40` | 保留开头行数 |
| `folding.tailLines` | `16` | 保留结尾行数 |
| `folding.maxErrorLines` | `30` | 中间最多保留多少条错误行 |
| `folding.exemptTools` | `read, todo_write, update_goal, ask_user_question` | 不折叠、不去重的工具 |
| `dedupe.enabled` | `false` | 是否启用重复输出去重（默认关，模型可能不回头看引用） |
| `dedupe.windowSec` | `90` | 去重窗口（秒），`0` 关闭 |
| `spill.retentionDays` | `7` | 落盘原文保留天数，`0` 不限 |
| `spill.maxFiles` | `500` | 落盘原文最多保留多少个文件，`0` 不限 |

## 折叠与去重怎么判断

- **折叠**：文本总长超过 `maxToolChars` 才触发；保留 `headLines` 行 + 中间最多 `maxErrorLines` 条错误行 + 末尾 `tailLines` 行；每行按预算裁剪，避免一条巨行吃掉全部额度。
- **落盘**：折叠前的全文写入 `$DSH_HOME/thrift-spill/<时间戳>-<callId>.txt`，标记里带路径。启动时和运行中每小时按保留策略清理一次（默认 7 天 / 500 个文件），清理失败不影响折叠。
- **去重**：只在同一会话、`windowSec` 秒内、前一份**未被折叠**时生效；前一份已被折叠（中间已丢）就跳过，避免丢信息。不同会话互不影响。
- **任务模式**：`mode: task` 时折叠阈值取 `max(设置值, 20000)`、头尾行取 `max(设置值, 80/30)`、错误行 `>=40`、去重强制关闭、字数预算忽略；设置页里的数值保留，切回 `lean`/`strict` 继续用。
- **豁免**：`read` 默认不折叠（它自带 offset/limit），需要强制折叠时从豁免列表里删掉。

## HTTP 接口

- `GET /frugal/api`：当前设置、规则元数据、累计折叠/去重统计。
- `POST /frugal/api`：`{ "settings": { ... } }`，经 `configEditor` 校验并写回，触发插件重载。

## 和同类插件的关系

| 插件 | 关系 |
|---|---|
| `dsh-go-caveman` | 同样做行级折叠 + 错误行；本插件不新增 restore 工具，用落盘路径 + `read` 恢复 |
| `dsh-plugin-save-token` | 做 TOON 表格化、抽样、跨轮去重，压缩更“聪明”；两者同时开折叠会叠加，建议只留一个 |
| `dsh-go-token-diet` | 只读观测与折叠旧区间；本插件专注“新输出 + 规则”，可共存 |
| `dsh-token-ledger` | 本插件的设置页读取它的花费数据做联动 |

## 已知限制

- 折叠粒度是文本块与行，不判断中间哪几行语义重要；`read` 默认豁免。
- 去重是内存窗口，插件重载后窗口清空；统计落盘但窗口不落盘。
- 任务模式只是“更保守的默认值 + 更强调准确”的规则，不能保证模型一定验证；真正关键的任务仍建议手动核对证据。
- 折叠会同时改变模型可见内容与结果卡展示，但会话日志里的原始事件不被改写。
- 规则是行为引导，不改变宿主工具权限，也不能强制模型执行。
- 与其它做工具输出压缩的插件同时启用会叠加处理。

## 开发

```sh
node --check index.js
node --check client.js
node --test test/frugal.test.mjs   # 行级折叠、去重、统计落盘、保存
```

## License

[MIT](LICENSE) © 2026 ToNight

---

<a id="english"></a>

## English

`dsh-frugal` is a cost-discipline plugin for DeepSeek Harness. It injects twelve toggleable cost rules into the system prompt, folds oversized tool output line-wise (keeping the head, the tail, and error lines), optionally dedupes identical tool output, spills the full text to disk, and keeps savings in `$DSH_HOME/frugal-stats.json` across restarts. Four modes — `off`, `lean`, `task`, `strict` — let you trade cost for accuracy; `task` forces conservative folding, disables dedupe, and ignores answer budgets.

Install with `dsh plugin --profile <profile> add github:LohriX/dsh-frugal`, use `/frugal` to switch modes, and configure everything under **Settings → Frugal discipline**.
