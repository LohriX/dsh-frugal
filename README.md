# dsh-frugal · 节俭纪律

<p align="center">
  <img src="icon.svg" width="96" height="96" alt="dsh-frugal icon">
</p>

<p align="center">
  给 <a href="https://github.com/deepseek-ai">DeepSeek Harness</a> 的成本纪律与工具输出压缩插件：<br>
  <b>把省 Token 变成每轮生效的规则，把大输出挡在上下文之外，保留可恢复的关键证据，并与「用量明细」联动。</b>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="#english">English</a>
</p>

---

## 它解决什么

同一个会话里继续做新任务，每一步都在为旧历史付费；把整段终端输出、整页截图、整份导出文件灌进对话，又会让后续每一步都更贵。

`dsh-frugal` 专注三件核心事，并保留一组轻量自身效果指标：

| 层 | 做什么 |
|---|---|
| **行为层** | 把 13 条降本规则写进系统提示，逐条可勾选；含工作流规则 `project`（项目上下文缓存） |
| **工具输出层** | 超长输出按类型结构化折叠（终端日志 / JSON / CSV / Git diff / 测试报告 / HTML / 源码），其余回退行级折叠；失败结果走错误安全折叠；原文落盘、随时可取回 |
| **历史治理层** | 入站归档（L1，进上下文前先归档）、原地小切（L2，整轮替换为卡片）、阶段折叠（L3，空闲时或模型按需折叠），并托管官方 compaction 提供方，在官方压缩前先做本地压缩 |

此外还有：项目上下文缓存（`project_context`）、回读感知阈值、循环保护、会话级暂停、推理前缀保护、Shadow 安全层、`/frugal` 命令与 `/frugal/api`、桌面端遥测小条。

> 只有第 1 层会改写系统提示；折叠、索引、失效与统计都是确定性的，不额外调用模型。

## 安装与启用

在本机把插件目录放进任意位置，然后在插件管理里添加该目录，或：

```sh
dsh plugin --profile <profile> add /path/to/dsh-frugal
```

也可以从 GitHub 安装上游版本：

```sh
dsh plugin --profile <profile> add github:LohriX/dsh-frugal
```

本地目录安装 / 符号链接后修改源码：在插件管理中重新启用即可重载服务端；`client.js` 改动需要刷新页面。**已打开的页面刷新一次**才会看到新版设置页与底部联动面板。

## 常用命令

```text
/frugal                          查看当前档位、规则数、本会话暂停/折叠/去重/结构化统计
/frugal off|lean|task|strict|adaptive   切换档位
/frugal budget 300               本会话回答字数控制在 300 字以内
/frugal pause                    暂停本会话折叠与去重（之后输出保持原样）
/frugal resume                   恢复本会话折叠与去重
/frugal reset                    清除本会话临时设置，恢复插件配置
```

`/frugal pause` / `resume` 只写入内存；插件重载后回到默认行为。`/frugal` 无参数时显示当前是否已暂停。

## 五个档位

| 档位 | 行为 |
|---|---|
| `off` | 不注入规则；折叠仍按设置执行 |
| `lean`（默认） | 成本规则 + 折叠（默认阈值 12000 字符） |
| `task` | 完成度与准确度优先：折叠阈值 ≥20000，头 80/尾 30/错误行 40，关去重，忽略字数预算 |
| `strict` | 在规则基础上要求每轮只做必要动作、汇报 ≤5 行 |
| `adaptive` | 按任务类型确定性调整折叠阈值与去重策略，无法判定时保守回退，不调用模型 |

`adaptive` 的分类依据是最近一条带文本的用户请求、工具名、工具参数、输出结构与失败状态；不会把历史请求拼进分类，也不会额外调用模型。`conservative` 策略取 `max(用户设置, 策略下限)`，其余策略使用固定值。完整阈值见 [docs/CONFIG.md](docs/CONFIG.md) 与 [docs/DETAIL.md](docs/DETAIL.md)。

## 13 条可勾选规则

新任务开新会话、批量执行、回答简短但证据完整、保住前缀缓存、工具面瘦身、按任务选模型、谷时跑批量、大文件只给结论、会话卫生、项目上下文缓存（`project`，0.7.0 新增）等；`rules.evidence` 与 `rules.fresh` 默认关，其余默认开。

## 三层上下文治理

| 层 | 触发时机 | 做什么 |
|---|---|---|
| **L1 入站归档** | `tools/post-execute`：工具结果进入上下文之前 | 超大输出先落盘，只把「短预览 + 落盘指针」送进上下文；`read` 独立阈值 `ingress.readMaxChars`（默认 36000 字符）；超出 `ingress.minChars`（默认 12000）的普通工具输出自动归档；超过 `ingress.largeChars`（默认 200000）总是归档；失败结果按 `ingress.errorMinTokens` 另设下限 |
| **L2 原地小切** | agent 空闲或轮中 `agent/pre-step`（完整工具步之后、下一步开始前），上下文达到阈值 | 把最旧的完整工具轮替换为 `user/message` 卡片，不调用模型；原文整份写入 `frugal-cuts`，卡片里带路径、工具名、原句、`read` 可读回；`localCut.wholeTurn: true` 为整轮换一张卡，`false` 只替换不匹配的 `tool/result` |
| **L3 阶段折叠** | agent 空闲（`agent/status` 为 `idle`）自动尝试；`frugal_fold` 工具按需 | 按经济学门槛把旧完整工具轮折叠成一张卡片；保留最近 `stageFold.keepRounds` 轮，单次最多折叠 `stageFold.maxRoundsPerFold` 轮；默认折叠至少净省 300 token 且需写摘要；模型也可手动调用 `frugal_fold` |

**L2 关键默认值**：保留最近 `localCut.keepRounds`（3）轮、至少保留 `localCut.keepTokens`（8000）token、`localCut.maxCardChars` 900、`localCut.chunkMax` 32000、`localCut.bigGate` 650000（超过该阈值交回官方压缩）、冷却 `coolDownMs` 0；轮中还有 `midTurn.enabled` / `midTurn.minTokens`（48000）等。所有字段见 [docs/CONFIG.md](docs/CONFIG.md)。

**与 live-compact 共存**：检测到 `live-compact` 服务或引擎时，`localCut.standDownForLiveCompact`（默认开）自动让位；`localCut.enabled: true` 且 `standDownForLiveCompact` 关闭时才强制启用。

**L3 自动折叠**：`stageFold.enabled`（默认开）、`autoMinTokens` 60000、`autoMinSavedTokens` 2000、`autoMaxPerRun` 1、`autoCooldownMs` 60000；`stageFold.notice` 默认关，开启后会在请求末尾追加 `fold_notice` 提示模型调用 `frugal_fold`。手动接口：`startSeq`/`endSeq`、`start_id`/`end_id`、`changes`（1–8 个折叠项，可一次提交）；可用 `summary: null` 删除已有摘要，`correction: true` 追加更正，`override: true` 原位改写已有摘要。

## 压缩与回读

### 结构化折叠

超过有效阈值且 `folding.structured` 为真时，先识别输出类型，使用专用策略；未识别或策略结果不够短时回退行级折叠（保留头尾 + 错误/警告行）。识别类型：`git-diff`、`test-report`、`json`、`csv`、`html`、`source`、`terminal-log`、未知类型按行级折叠。原文始终先写入 `$DSH_HOME/thrift-spill/`，折叠标记里给出绝对路径与字符/行数说明，模型可用 `read` 的 `offset`/`limit` 按行读回。

### 失败输出安全折叠

`result.isError === true` 时不再跳过或普通去重：错误摘要保留首尾与首次出现行；堆栈按应用代码帧优先，内部/依赖帧只留头尾；重复错误合并为计数；超长错误日志保留首尾与落盘路径；未匹配到常见错误的 `isError` 输出保留首尾与中间采样，不静默丢弃内容。

### 回读感知阈值

模型主动用 `read` 读回某份落盘原文，说明这次折叠可能折过头。`folding.readbackAdaptive`（默认开）对同一会话 + 工具名 + 输出类型自适应：仅在 `readbackWindowSec`（默认 300 秒）窗口内回调该类型阈值，1 次回读约提升到基准与最大倍数的中间值，2 次及以上取完整倍数（`readbackMaxBoost`，默认 2）；只上调 `folding.maxToolChars`，不改档位、保留行数、错误行数或去重策略；只在本机内存存因果表，重载/重启后清空。

### `frugal_context` 工具与官方摘要备份

全局注册、可在设置关闭 `project.enabled` 之外独立使用（工具名 `frugal_context`）：

- `action=list`：列出当前会话里 Frugal 原地小切、阶段折叠与官方 `compaction/summary` 的可回读记录与入口；
- `action=directory`：按 `cut/fold/official` 分组目录，并标注能回读的 seq 区间与「入口」；
- `action=read`：按替换掉的旧事件 `seq` 或官方摘要 `compactionId` 读取原文/摘要；支持 `offset`/`limit`/`column` 分页；`[自]` 仅指本条会话事件；
- `action=find`：在旧事件与官方摘要中搜索关键词，返回匹配行号与片段。

官方 `compaction/summary` 会由 `$DSH_HOME/frugal-official/<compactionId>.json` 记录；`frugal_context` 优先从会话日志读取。`0.23.0` 起：`frugal_context` 原文回读计入恢复统计；支持按 `callId`/路径读取 ingress 原文；源码预览优先保留真实代码片段。

### Shadow 安全层

- 内容寻址的不可变归档：`$DSH_HOME/frugal-shadow/<sha256>.txt`，归档 ID 即原文 SHA-256；同一内容重复归档复用已有文件。
- 原子写入：先写临时文件再 `rename`；元数据 sidecar 记录 `kind`、`sessionId`、`seqs`、长度与创建时间。
- 读取校验：`readShadow(idOrPath)` 重新计算 SHA-256，与 ID 不一致返回 `hash-mismatch`；路径越界返回 `outside-shadow`。
- `frugal_context action=read` 支持 `<shadow:id>` 读取；备份轮转由 `shadow.retentionDays`（默认 7）、`shadow.maxFiles`（默认 500）、`shadow.maxBytes`（默认 0 不限）控制，清理过期/超量归档并清理失去 `.txt` 的孤儿 sidecar。

### 官方 compaction 接管

`cordis.patch.yml` 额外挂载 `frugal-compaction` 行（`dsh-frugal/compaction`），接管官方 `compaction-basic`：`FrugalCompactionEngine` 继承 `BasicCompactionEngine`，重写 `compactNeeded` 与 `summarize`。触发 `pressure` 或 `context-overflow` 时，若上下文未达 48000 token 或溢出，先尝试自动阶段折叠，再调用一次 L2 原地小切（遵守 `keepRounds` 与 `reasoningGuard`），最后交给 `super.compactNeeded()`。对工具轮为主输入使用确定性抽取式摘要（`provider: 'frugal'`, `model: 'frugal-extract'`）；纯对话输入仍调用官方压缩。若 `BasicCompactionEngine` 不可用或未注册，会自动退回官方 / 占位压缩，不会让会话失去压缩能力。详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 保护、项目上下文与统计

### 循环保护（硬上限）

`tools/post-execute` 观察每次工具调用，命中任一条件判为疑似循环：

- **连续相同结果**：连续 `protection.maxIdenticalResults`（默认 6）次工具结果在忽略时间戳、UUID、数字和空白后几乎相同（结果文本至少 `minResultChars`，默认 400）；
- **同一工具连续调用**：同一工具连续调用达到 `protection.maxConsecutiveSameTool`（默认 30）次；`read`、`grep`、`glob`、`web_search`、`web_fetch`、`apply_patch`、`edit`、`write` 等批量工具，以及 `pwsh`、`bash`、`shell`、`cua_run_code`、`terminal` 等通用执行/终端工具豁免（不计数也不重置）。

命中后本轮工具结果被替换为「疑似循环，已停止」，并在下一次 `agent/pre-step` 直接拒绝该步、结束本轮，不依赖模型自觉。`protection.enabled`、`maxIdenticalResults`、`maxConsecutiveSameTool`、`minResultChars`、`exemptTools`、`transparentTools` 均可在设置页开关和调整。

### 推理前缀保护

`reasoningGuard.enabled`（默认 `true`）语义与 `live-compact` 的 `appendOnlyReasoningGuard` 对齐：保护思考/推理块（`encrypted` / `redacted` / signature / `thoughtSignature` / `reasoning` 与 `thinking` 块）不被折叠替换；空推理块、普通 `reasoning` 与 `openai-completions` 的 replayState 不阻止。L2 整轮小切会整体移除助手消息，因此跳过含保护推理的轮次；单结果模式只替换 `tool/result`，同样跳过受保护轮次。关闭后不再做上述检查。

### 会话级暂停与状态持久化

`/frugal pause|resume`、`/frugal <mode>`、`/frugal budget <n>` 会写入 `$DSH_HOME/frugal-sessions/<sessionId>.json`（`mode`、`budget`、`paused`），重载后仍生效。`/frugal reset` 清除该会话状态。`/frugal/api` 返回 `layers.l1`（入站归档次数/少送入字符）、`layers.l12h`（原地小切）、`layers.l13`（阶段折叠）、`folds`、`tokensSaved`。

### `project_context` 工具（项目上下文缓存）

通过 `project_context` 工具使用，按项目根目录持久化到 `$DSH_HOME/frugal-projects/<路径 hash>/state.json`，跨会话复用：

| action | 作用 |
|---|---|
| `get`（默认） | 读取项目上下文；缓存不存在则首次建索引；每次按磁盘内容 SHA-256 校验，文件变化则重建依赖图并失效受影响摘要 |
| `refresh` | 强制重建索引（仍按实际差异报告变化与失效） |
| `dependents` | 传 `files`，返回直接/间接依赖这些文件的文件、相关有效知识、自动失效信息 |
| `remember` | 保存已确认的项目知识 `text`（≤4000 字），可关联 `files`；关联文件变化时自动失效；不传 `files` 为显式 `keep` |
| `forget` | 传 `id`（或唯一前缀）删除摘要 |

推荐工作流：`get` 建立/读取索引 → 阅读工具返回的入口与核心文件 → `remember` 保存确认过的结构、组件、依赖 → 改完运行测试再 `remember` 更新说明。

索引内容：目录与文件统计、语言分布、入口候选、核心文件、`package.json` 信息、组件名与所在文件、相对导入依赖边、外部依赖（npm 等）。缓存做敏感信息排除（`.env`、密钥、凭证目录等）与容量/生命周期限制（`project.maxProjects` 默认 64、`project.retentionDays` 默认 30、`project.maxFiles` 3000、`project.maxFileBytes` 524288、`project.maxDepth` 12）。详见 [docs/DETAIL.md](docs/DETAIL.md)。

### 轻量效果统计与「用量明细」联动

插件只记录 **Frugal 自身造成的影响**，不采集、不重算、不保存完整用量与费用：

- `folds` / `dedupes` / `structured` 次数，`originalChars` / `finalChars` / `savedChars`，`restores`、`boosted`、`cuts` / `cutOriginalChars` / `cutSavedChars` 等；
- `tokensSaved = round(savedChars / 3)` 只是按约 3 字符/Token 的上下文档位估算，不是真实用量、不是账单，也不是任务成功率的证明；
- 页面底部只保留联动面板：引用 `dsh-token-ledger` 的 `GET /token-ledger/api?days=1` 显示今日花费、平均每步、最贵一步；未安装时隐藏。Frugal 不采集、不重算、不保存任何金额口径；
- 不新增「用量明细」面板、会话日志 use 扫描、语言统计、`tool/call` 统计、价格表、CNY/USD 折算、按会话/任务成本报告、成本仪表盘和 `pricing.*` 配置（旧配置字段可保留，不参与计算，也不导致启动失败）。

统计写入 `$DSH_HOME/frugal-stats.json`（version 2，兼容读取 v1 与旧 v2 字段）；去重、折叠等叠加计算不重复计入；会话明细持久化最近 100 个（按 `savedChars` 排序）；重载不清零。

### Web 遥测 dock

客户端在 `conversation.composer.dock` 注册一个只读小条（id `frugal`，order 2），每 5 秒读取 `/frugal/api?session=<当前会话>`，显示节省 token 与 `folds`/`cuts`/`boosted`、分层统计；点击展开「节俭」。上下文 token 与缓存命中率来自最近一条 `assistant/message` 的 `usage` 字段，少送入字符数来自 Frugal 自身统计。详情中的完整统计、规则与配置按钮跳转到设置页。

### HTTP 接口

- `GET /frugal/api`：当前设置、规则元数据、轻量效果统计与 `canEdit`。`stats` 包含 `folds`/`dedupes`/`structured`/`restores`/`boosted`/`cuts`/`cutOriginalChars`/`cutSavedChars`/`originalChars`/`finalChars`/`savedChars`、计算字段 `tokensSaved` 与 `cutTokensSaved`（约 3 字符/Token 估算）与 API 兼容别名 `chars = savedChars`、`sessions`（含 `live` 最近一条 `assistant/message` 的 `contextTokens`/`promptTokens`/`cacheReadTokens`/`cacheHitRate`/`at`）。旧的 `?dashboard=1`、`?range=` 参数仍被接收但忽略；兼容旧版返回完整 API，不含 `dashboard`、`pricing` 等字段。
- `POST /frugal/api`：`{ "settings": { ... } }`，字段为 `rules/folding/dedupe/spill/project/ingress/localCut/stageFold/compaction` 等（不含 `pricing`），与服务端当前值合并后再规范化、经 `configEditor` 校验并写回。请求体上限 128 KiB；没有配置编辑服务的 profile 返回 409 或提示仍需编辑 `cordis.patch.yml`。

## 配置

设置修改后需重新启用插件或重启生效。完整字段（86 项，来自插件 `Config` schema）见 **[docs/CONFIG.md](docs/CONFIG.md)**；下表只列最常用的：

| 字段 | 默认 | 说明 |
|---|---|---|
| `mode` | `lean` | `off` / `lean` / `task` / `strict` / `adaptive` |
| `language` | `zh` | 注入规则的文案语言 |
| `answerBudgetChars` | `0` | 回答字数上限，`0` 不限 |
| `rules.<id>` | 除 `evidence`/`fresh` 外为 `true` | 13 条规则布尔值，含 `project` |
| `folding.enabled` | `true` | 是否折叠超长工具输出（含失败输出安全折叠） |
| `folding.structured` | `true` | 是否启用结构化策略；关闭后全部回退行级折叠 |
| `folding.maxToolChars` | `12000` | 折叠阈值；`adaptive`/`task` 按策略调整 |
| `folding.readbackAdaptive` | `true` | 回读后上调阈值 |
| `dedupe.enabled` | `false` | 重复输出内存去重（adaptive 部分任务强制开；task 强制关） |
| `ingress.enabled` | `true` | 是否启用 L1 入站归档 |
| `localCut.enabled` | `true` | 是否启用 L2 原地小切 |
| `stageFold.enabled` | `true` | 是否启用 L3 阶段折叠 |
| `project.enabled` | `true` | 是否启用 `project_context` 工具 |
| `reasoningGuard.enabled` | `true` | 推理前缀保护 |
| `protection.enabled` | `true` | 循环保护硬上限 |

> 设置页修改经 `configEditor.edit` 写回并触发插件重载；无配置编辑服务时返回 409 / 提示编辑 `cordis.patch.yml`。其余保留字段（如 `pricing.*`）已不再解析，旧配置存在也不影响启动，可自行清理。

## 数据文件

| 路径 | 内容 |
|---|---|
| `$DSH_HOME/frugal-stats.json` | v2 轻量效果统计（兼容 v1 / 旧 v2 字段），只写 Frugal 自身指标 |
| `$DSH_HOME/thrift-spill/<时间戳>-<callId>.txt` | 折叠/入站归档前落盘原文；折叠后指向此处；不清理历史 |
| `$DSH_HOME/frugal-cuts/<时间戳>-<会话>-<事件序号>-<序号>.txt` | 原地小切工具结果全文备份（含工具名、调用 ID、源事件序号等）；`localCut.retentionDays` / `maxFiles` 控制清理；卡片带路径可 `read` 按行回读；整轮备份名 `<...>-round-<start>-<end>-<seq>.txt` |
| `$DSH_HOME/frugal-shadow/<sha256>.txt` + `<sha256>.json` | Shadow 内容寻址归档与元数据 sidecar；按 retention / maxFiles / maxBytes 轮转清理 |
| `$DSH_HOME/frugal-sessions/<sessionId>.json` | 会话级控制状态（mode / budget / paused），重载后继续生效 |
| `$DSH_HOME/frugal-decisions.jsonl` | L1/L2/L3/官方压缩的关键决策日志（追加写入、尽力而为、best effort，不拖慢流程） |
| `$DSH_HOME/frugal-projects/<sha1(项目路径)>/state.json` | 项目索引、SHA-256 文件指纹、依赖图、有效/失败知识摘要；同目录下 `*.lock` 为跨进程短暂锁、`*.tmp` 为原子写入临时文件 |

## 已知限制

- `tokensSaved` 是「约 3 字符/Token」的估算，**不是**真实 API 用量、费用或账单；`dsh-token-ledger` 负责的才是实际用量/费用。
- 旧版迁移计费与原字符统计可以保留但不可精确还原；统计只记录 Frugal 自身行为。
- 规则是行为引导，不改宿主或工具权限；被多个工具插件叠加时效果会叠加。
- 插件/档案内置的 `dsh-frugal` 折叠只作用于已发送的历史，不会改写已发送消息，也不会追加、撤销或删除历史。
- 普通工具被折叠后，后续 `read` 或 `frugal_context` 读回落盘可恢复统计与证据；图片、非文本、长度不够的内容不折；已知错误或低置信输出不静默丢弃。
- `ingress.dynamic` 依据历史用量估算阈值，可能和真实计费有偏差；`ingress.preview` 是短预览而非原文保证；回读因果表仅在内存。
- 会话状态持久化只覆盖 `frugal` 的会话状态；L2/L3 设置在后续会话中不会溯及已发送消息。
- 与 `live-compact` 同时启用时，原地小切默认让位（`standDownForLiveCompact`）；如关闭可强制本插件接管，风险自负。
- 折叠、Shadow、阶段折叠对旧历史的读取依赖落盘文件，删除 `thrift-spill` / `frugal-shadow` / `frugal-cuts` 会失去相应回读能力。
- 合并/接管官方 compaction 时 `summarize` 的确定性摘要可能丢掉细节，需要精确时请用 `read` 读回落盘或 `frugal_context`。
- 卡片是旧内容摘要、不是新指令；`frugal_fold` 只能在当前已完成工具轮上操作，且依赖已写入的摘要与证据。

## 开发与测试

```sh
node --check index.js
node --check client.js
node --test test/frugal.test.mjs test/adaptive.test.mjs test/project.test.mjs test/structured.test.mjs test/features.test.mjs
# 或
npm test
```

测试覆盖：规则/配置/开销、折叠/去重/轻量效果统计持久化、HTTP、adaptive 分类与策略、错误安全折叠、项目索引与依赖/失效/持久化、结构化策略等。

## License

[MIT](LICENSE) © 2026 Tonight

---

<a id="english"></a>

## English

`dsh-frugal` is a cost-discipline and tool-output compression plugin for DeepSeek Harness.

- **Cost rules:** 13 toggleable rules injected into the system prompt; five modes `off`, `lean` (default), `task`, `strict`, `adaptive` (deterministic classification from the latest request, tools, output structure and failure state; conservative fallback; no extra model calls).
- **Three-layer context governance:** L1 ingress archiving before output enters context (short preview + spill pointer); L2 local cuts replacing the oldest complete tool turns with a summary card at idle or mid-turn; L3 stage folding at idle or on demand via `frugal_fold`, with deterministic extraction summaries. Local cut yields when live-compact is active.
- **Compression & recovery:** structured folding by output type (terminal logs, JSON, CSV, git diffs, test reports, HTML, source) with line-level fallback; safe folding for failed output; readback-aware thresholds; `frugal_context` (`list` / `directory` / `read` / `find`) recovers old events, stage-fold cards, official compaction summaries, and ingress full text by `callId`/path; content-addressed Shadow archives with SHA-256 verification.
- **Protection & project context:** reasoning-prefix guard, loop hard limits, session pause/resume; `project_context` persists project index, SHA-256 fingerprints, dependency graph, and confirmed knowledge.
- **Stats & interface:** Frugal-only lightweight stats (`tokensSaved` is an estimate, not billing); footer links to `dsh-token-ledger` for actual cost. `GET/POST /frugal/api`, a small composer dock, and the settings page. Commands: `/frugal`, `/frugal off|lean|task|strict|adaptive`, `/frugal budget <n>`, `/frugal pause|resume|reset`.

Full config: [`docs/CONFIG.md`](docs/CONFIG.md). Implementation details: [`docs/DETAIL.md`](docs/DETAIL.md). See the Chinese sections above for exact thresholds, data files, limitations, and tests.
