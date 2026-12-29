# dsh-frugal · 节俭纪律

<p align="center">
  <img src="icon.svg" width="96" height="96" alt="dsh-frugal icon">
</p>

<p align="center">
  给 <a href="https://github.com/deepseek-ai">DeepSeek Harness</a> 的成本纪律与工具输出压缩插件：
  <b>把省 Token 变成每轮生效的规则，把大输出挡在上下文之外，保留可恢复的关键证据，并与「用量明细」插件联动。</b>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <a href="#english">English</a>
</p>

---

## 它解决什么

同一个会话里继续做新任务，每一步都在为旧历史付费；把整段终端输出、整页截图、整份导出文件灌进对话，又会让后续每一步都更贵。

`dsh-frugal` 专注三件核心事，并保留一组轻量自身效果指标：

1. **行为层**：把 13 条降本规则写进系统提示，逐条可勾选；新增「项目上下文缓存」工作流规则。
2. **工具输出层**：超长输出按类型结构化折叠（终端日志 / JSON / CSV / Git diff / 测试报告 / HTML / 源码），其余回退行级折叠；失败输出单独安全折叠，绝不随便截断错误证据；原文落盘可随时取回。
3. **项目上下文层**：Project Context Cache 持久化项目结构、文件 SHA-256 指纹、组件/依赖关系与已确认知识；跨会话复用，文件变化后自动失效受影响摘要，并在读取前排除敏感路径、对可读文本做凭据扫描。
4. **轻量效果统计与联动**：只记录 Frugal 自身造成的折叠/去重/结构化次数、原文字符数、最终字符数、少送入上下文的字符数、原文恢复次数与回读后上调阈值次数，并据此给出约 3 字符/Token 的规模估算。完整 Token usage、API 费用与会话成本由独立的 `dsh-token-ledger`「用量明细」插件负责，本插件设置页只引用它的今日汇总，不维护第二套计费系统，也不把估算节省量表述为真实账单节省。
5. **历史工具结果层（L2 整轮替换）**：agent 空闲或轮中（完整工具步之后）且上下文达到阈值时，把较旧的完整工具轮（助手 tool-call 消息 + 全部配对结果）整体替换为一张摘要卡（保留最近 N 轮、错误与非文本结果不动），不调用模型；并接管官方 compaction 提供方（`FrugalCompactionEngine`），在官方压力/溢出压缩前先做一次原地小切。

只有第 1 条是行为引导；折叠、索引、失效、统计都是确定性的，不额外调用模型。

## 功能

### 13 条可勾选规则

新任务开新会话、批量执行、回答简短但证据完整、保住前缀缓存、工具面瘦身、按任务选模型、谷时跑批量、大文件只给结论、会话卫生、定期复盘、项目上下文缓存、关键结论给证据、长任务优先新会话（`evidence` / `fresh` 默认关，其余默认开；`project` 是 0.7.0 新增）。

### 五个档位

| 档位 | 行为 |
|---|---|
| `off` | 不注入规则；折叠仍按设置执行 |
| `lean` | 默认：成本规则 + 折叠（默认阈值 12000 字符） |
| `task` | 完成度与准确度优先：折叠阈值 ≥20000、头 80/尾 30/错误行 40、关去重、忽略字数预算、不注入「回答短而有用」 |
| `strict` | 在规则基础上要求每轮只做必要动作、汇报 ≤5 行 |
| `adaptive` | 按任务类型确定性调整折叠阈值与去重策略，无法判定时保守回退，不调用模型 |

`adaptive` 的分类依据是最近一条带文本的用户请求、工具名、工具参数（命令/路径等）、输出结构与失败状态；不会把历史用户请求拼进当前任务。优先采用输出结构与显式状态（`isError`/测试报告/git-diff/CSV），随后按确定性线索分类。`conservative` 策略取 `max(用户设置, 策略下限)`，`aggressive`/`moderate` 使用策略固定值：

| 任务类型 | 判定线索（确定性关键词/工具/类型） | 阈值 | 头/尾/错误行 | 去重 |
|---|---|---|---|---|
| 简单问答 | 解释/是什么/翻译/简短问答；无任务文本时，只读搜索类工具且参数不含源码文件 | 4000 | 24/8/10 | 跟随设置 |
| 普通网页修改 | 页面/CSS/React/组件/按钮等网页线索，或 `.html`/`.css`/`.tsx`/`.vue` 等前端文件 | 12000 | 36/14/20 | 跟随设置 |
| 多文件重构 | 重构/重命名/批量修改/提取公共/迁移/跨文件 | ≥20000 | ≥60/24/30 | 强制关 |
| Debug（含测试） | 报错/异常/调试/bug/failing/修复；测试命令、写/运行测试任务、测试报告；任何 `isError` 工具结果 | ≥30000 | ≥80/40/80 | 强制关 |
| 数据分析 | CSV 输出，或 CSV/Excel/pandas/SQL/统计/报表/图表/数据集线索 | 16000 | 40/16/20 | 强制关 |
| 复杂项目开发 | 全栈/完整项目/从零/架构/多模块/生产级 | ≥24000 | ≥80/30/40 | 强制关 |
| Git 操作 | `git` 工具/命令、提交/分支/暂存/查看差异等任务文本、`git-diff` 输出 | ≥30000 | ≥80/40/80 | 强制关 |
| 通用（保守） | 默认回退：无法确定类型的代码编辑、短任务或未知任务 | ≥20000 | ≥60/24/30 | 强制关 |

### 结构化折叠

超过有效阈值且启用 `folding.structured` 时先识别输出类型，使用专用策略；未识别或策略结果不够短时回退现有行级折叠（保留头尾 + 错误/警告行）。

| 输出类型 | 识别线索 | 保留内容 |
|---|---|---|
| `git-diff` | `diff --git` / unified diff | 所有文件路径与 `+A/-D` 统计；源码/配置/测试/小 diff 优先完整保留 hunk 与 `+/-` 行；生成物/lock/快照最后；预算不足才裁剪并说明 |
| `test-report` | Jest/Vitest/pytest/go test/cargo test/TAP 输出或测试命令 | 汇总行、失败测试名、失败块、断言差异、错误消息与关键堆栈帧（应用代码帧优先）；淘汰通过明细 |
| `json` | 可解析的 JSON 对象/数组 | 按字段结构折叠：长度、字段名与类型、数组元素 schema、首尾少量样例，长字符串截短 |
| `csv` | 逗号/制表符/分号/竖线分隔的首行 + 多行数据 | 表头、行列数；每列空值/去重/数值统计（最小/最大/均值）、IQR 离群值；畸形行、离群行、错误警告行带原始行号 |
| `html` | doctype/html/标签密集片段 | title、标题、landmark、表单字段、脚本/样式/图片/链接摘要与缩进 DOM 轮廓 |
| `source` | 源码扩展名或 import/function/class/def 等特征 | 导入关系、顶层声明签名、错误/警告/TODO/FIXME/export default 等相关代码线索 |
| `terminal-log` | 带时间戳/级别/堆栈的终端日志 | 保留错误/警告及其邻近上下文、优先保留应用堆栈帧；保留首尾；时间戳/数字/UUID 归一化后的重复模板折叠为计数（≥3 次），带原始行号；超长时按预算裁剪并说明 |
| 未知 | 普通文本 | 回退行级折叠：保留头尾与错误/警告行（含中文关键词）；空白或极短内容保持原样 |

原文始终先写入 `$DSH_HOME/thrift-spill/`，折叠标记里给出绝对路径与字符/行数说明，模型可用 `read` 的 `offset`/`limit` 按行读回。折叠/去重后变短才会替换；结果不短于原文时保持原样。

### 失败输出安全折叠

`result.isError === true` 时不再直接跳过，也不走普通折叠/去重：

- 错误摘要：中间的错误/警告行按归一化模式分组，保留摘要与首次出现行号；尾部汇总保留。
- 错误堆栈：提取错误后的堆栈，应用代码帧优先、内部/依赖帧只留头尾少量；预算不够时优先保堆栈而不是保日志头尾。
- 重复错误：相同模式（忽略时间戳、数字、UUID、hex id）只完整展示第一次，其余合并为引用并给出次数。
- 超长错误日志：保留首尾、错误上下文和落盘路径；全文落盘供按行读取。
- 未匹配到常见错误关键词的 `isError` 输出：保留首尾与中间采样并明确标注，不会静默丢光内容。
- 未超过阈值的错误输出完全不改。

### 回读感知阈值（Readback-aware）

模型主动用 `read` 读回某份落盘原文，说明这次折叠可能折过头了。启用 `folding.readbackAdaptive`（默认开）后：

- 按 `会话 + 工具名 + 输出类型` 关联回读记录；只有读取 `$DSH_HOME/thrift-spill/` 内文件、且能对应到本进程刚写出的折叠记录时才计入。
- 在同一归因键的 `readbackWindowSec`（默认 300 秒）内上调后续折叠阈值：1 次回读约提升到基准与最大倍数的中间值（默认 `maxBoost=2` 时为 1.5 倍），2 次及以上用到完整倍数（默认 2 倍）；窗口过期后自动回落。
- 只上调 `folding.maxToolChars`（封顶 1,000,000），不改档位、保留行数、错误行数或去重策略；不同会话、不同工具或不同输出类型互不影响。
- 只在内存保存归因表（上限各 2000 条），重载/重启后清空；它不会改写已发送的历史，也不读取或修改 `dsh-live-compact` 的 L2/L3 数据。

### 循环保护（硬上限）

在 `tools/post-execute` 观察每次工具调用，命中任一条件即判定为疑似循环：

- **连续相同结果**：连续 `maxIdenticalResults`（默认 6）次工具结果在忽略时间戳、UUID、数字和空白后几乎相同（结果文本至少 `minResultChars` 个字符才参与判断）。
- **同一工具连续调用**：同一工具连续调用达到 `maxConsecutiveSameTool`（默认 30）次。`read`、`grep`、`glob`、`web_search`、`web_fetch`、`apply_patch`、`edit`、`write` 等批量工具，以及 `pwsh`、`bash`、`shell`、`cua_run_code`、`terminal_*` 等通用执行/终端工具豁免；`todo_write`、`update_goal` 透明（既不计数也不重置）。通用工具连续调用通常是不同命令，真正的重复仍由「连续相同结果」条件兜底。

命中后本轮工具结果会被替换为错误提示「疑似循环，已停止」，并在下一次 `agent/pre-step` 直接拒绝该步、结束本轮，不依赖模型自觉。新的用户消息会重置该 agent 的计数。配置在 `loopGuard` 下：`enabled`、`maxIdenticalResults`、`maxConsecutiveSameTool`、`minResultChars`、`exemptTools`、`transparentTools`；设置页「循环保护（硬上限）」可开关和调整两个上限。

### 会话级暂停（`/frugal pause|resume`）

- `/frugal pause`：暂停当前会话的折叠与去重，新的工具输出保持原样、不新落盘、不更新效果统计；`read` 读取落盘原文的 `restores` 仍照常计数。其他会话不受影响。
- `/frugal resume`：恢复当前会话的折叠与去重。
- `/frugal reset`：清除本会话的档位、预算与暂停状态，回到插件配置。
- `/frugal`（无参数）会显示当前会话是否已暂停。暂停状态只在内存，插件重载后回到默认行为。

### 入站归档（L1，工具结果进入上下文前）

`ingress` 控制。在 `tools/post-execute` 里，工具结果进入上下文之前先判断是否归档：

- 动态模式关闭（`ingress.dynamic: false`）时，普通工具输出超过 `ingress.minChars`（默认 12000 字符，约 4K token）即归档；`read` 输出超过 `ingress.readMaxChars`（默认 36000 字符，约 12K token）也归档，**即使 `read` 在 `folding.exemptTools` 中**；超过 `ingress.largeChars`（默认 200000 字符）的输出总是归档。错误结果走独立的 `ingress.errorMinTokens`（默认 8000 token）下限，可用 `ingress.errorEnabled: false` 关闭。
- **动态经济学（默认，`ingress.dynamic: true`）**：普通工具的阈值不是固定字符数，而是按 `ingress.economics.rates`（输入/缓存读/输出相对费率，默认 `[1, 0.1, 4]`）、`cacheWriteMultiplier`、当前上下文 token（来自最近一次 assistant usage）、`carrySteps` 与回读概率 `qOffload` 在线估算：上下文越大、缓存读越便宜，阈值越低；回读越频繁（`qOffload` 越高），阈值越高。默认参数与 live-compact 1.3.5 对齐：`previewTokens=650`、`qOffload=0.10`（Beta-Binomial 冷启动）、往返开销 400/350 token、重载切片 1000 token；动态模式**不再叠加 `minChars` 的 4K token 下限**，阈值完全由经济学估算决定（100K 上下文约 1.7K token）。回读 `thrift-spill` 原文时 `qOffload += qReadbackStep`（默认 0.1），连续未回读时按 `qDecayStep`（默认 0.02/步）缓慢下降，夹在 `[minQ, maxQ]`。`ingress.dynamic: false` 时退回固定字符阈值。
- **实测确认**：非 `read` 工具在生成预览后还会调用 `shouldOffloadMeasuredIngress`，按实际预览 token 再确认一次是否划算；不划算则保留原文。
- **读取分类**：`classifyToolOperation` 识别 `read`、`presentationMeta.liveCompact.ingress === 'read'`、`presentationMeta.toolOperation` 为只读 `content`，以及 PTC `run_code` 的子调用全部为读取类工具；这些走 `readMaxChars` 阈值。
- **预览绑定**：归档时在 spill 旁写 `<path>.meta.json`，记录全文 SHA-256、spill 文件 SHA-256/长度与预览 SHA-256；回读 spill 原文时校验绑定，不匹配会记录警告。
- 归档时把全文写入 `$DSH_HOME/thrift-spill/`，只把一段短预览 + 落盘指针送回模型。预览上限 `ingress.previewChars`（默认 2000 字符），优先保留**数值表**（JSON 数组/NDJSON/CSV 的数值列，带行号，见 `lib/tables.js`），其次复用结构化摘要（JSON/CSV/Git diff/测试报告/HTML/源码/日志），否则头尾摘录；这与 live-compact 的 ingress offload 对齐，预览远小于 `folding.maxToolChars`。
- 普通工具在 `ingress.dynamic: false` 时尊重当前档位的折叠下限：`task` / `adaptive` 保守任务的 `folding.maxToolChars` 高于 `ingress.minChars` 时，按更高的阈值归档；`read` 使用独立的 `readMaxChars`。
- 读取 `thrift-spill` 原文时跳过归档，避免递归；`edit`/`write`/`todo_write`/`update_goal`/`ask_user_question`/`subagent_run`/`job_kill`/`job_list`/`frugal_context`/`frugal_fold`/`project_context`/`live_compact_context` 默认豁免。
- 归档失败或预览没有变短时保留原文；统计计入 `folds` / `structured` / `savedChars`。

### 原地小切（L2，整轮替换为卡片）

在 agent 空闲（`agent/status` 为 `idle`）或轮中（`agent/pre-step`，一个完整工具步刚结束、下一步即将开始）且上下文达到对应阈值时，扫描当前会话 surface 中**完整配对**的工具轮：

- 一个工具轮 = 一条含 `tool-call` 块的助手消息 + 它全部配对成功的 `tool/result`；任何用户/系统/其他 surface 消息都会结束当前轮，因此不会跨用户消息切。
- 保留最近 `localCut.keepRounds` 轮原样；只处理更早的轮次。
- **分块与收尾策略**：`localCut.chunkMax`（默认 32000 token）把可切轮次分块，`chunkMin`（默认 1000 token）过滤收益不足的块；`pointerTokens > 0` 时超过该 token 的整轮只保留指针卡；`keepRoundTokens`（默认 32000 token）额外保留最近若干轮直到累计 token 达到该值；`bigGate`（默认 650000 token）超过后停止本地小切、交给官方压缩；`turnEndMinGain`（默认 0）要求空闲/轮末批次总预计净省达到门槛；`cooldownMs`（默认 0）在官方压缩后冷却一段时间。
- **整轮替换（默认，`localCut.wholeTurn: true`）**：把一轮的助手 tool-call 消息与全部配对结果整体替换为一张 `user/message` 卡片（`source.kind = 'frugal-cut'`），使用官方 `compaction/prune` + `surfaceOp: { op: 'replace', startSeq, endSeq }` 协议；卡片包含助手说明、每个工具名与参数预览、结果摘要（优先结构化摘要，否则头尾摘录），长度 ≤ `localCut.maxCardChars`，至少省 `localCut.minSavedChars` 字符才替换。含错误结果、非文本块、已切过卡片或受保护推理的轮次不做整轮替换，回退到单结果模式。
- **单结果回退（`localCut.wholeTurn: false` 或整轮不满足条件时）**：只替换纯文本、非错误、长度 ≥ `localCut.minResultChars` 的 `tool/result`，助手消息保持原样。
- 每次替换前先写备份 `$DSH_HOME/frugal-cuts/<时间戳>-<会话>-round-<start>-<end>-<序号>.txt`（整轮）或 `<时间戳>-<会话>-<事件序号>-<序号>.txt`（单结果）；卡片里带备份路径，可用 `read` 按行读回。
- 不调用模型、不接管官方 compaction；错误结果、含图片等非文本块的结果、最近 N 轮保持原样；每次空闲最多切 `localCut.maxPerRun` 个动作（整轮或单结果各计 1 次）。
- **轮中小切**：由 `localCut.midTurn` 控制。只在 `agent/pre-step` 返回 `enter` 后、`agent.status === 'running'`、`session.seq` 未变、最后两个事件是 `step/end` + `tool/result`、surface 最后节点是该 `tool/result`、没有排队消息时触发；默认 `minTokens=48000`、`maxPerRun=2`、`maxPerTurn=2`、`stepGap=2`。每轮最多切 `maxPerTurn` 个动作，两次小切至少间隔 `stepGap` 步；与空闲小切共用 `keepRounds`、`minResultChars`、`maxCardChars`、`minSavedChars` 和备份。
- 卡片带 `[dsh-frugal 原地小切]` 标记和备份路径，已切过的卡片不会再次切；备份按 `localCut.retentionDays` / `localCut.maxFiles` 清理。
- **与 live-compact 并存时默认让位**：检测到 `live_compact_context` 工具或 `SpineCompactionEngine` 时跳过（`localCut.standDownForLiveCompact: false` 可关闭该保护）。卸载 live-compact 后，只要 `localCut.enabled` 为 `true` 就会自动启用。

### 阶段折叠（L3，自动 + 模型按需）

`stageFold` 控制。空闲时（`agent/status` 为 `idle`）先尝试**自动阶段折叠**，模型也可通过 `frugal_fold` 工具按需提交摘要；请求末尾还会按经济学门槛临时附加一条 fold notice，提示模型可以折叠：

- **自动阶段折叠（默认，`stageFold.auto: true`）**：上下文达到 `stageFold.autoMinTokens`（默认 60000）时，把最旧的连续工具轮区间折叠成一张确定性摘要卡（不调用模型）。经济学门槛：旧区间估算 token − 卡片估算 token 必须 ≥ `max(stageFold.autoMinSavedTokens, ceil(旧区间 token × 1%), 256)`，且同一会话在 `stageFold.autoCooldownMs`（默认 60000ms）内不重复自动折叠；每次最多 `stageFold.autoMaxPerRun`（默认 1）个区间。摘要卡带 `[dsh-frugal 阶段折叠]` 标记、`source.kind = 'frugal-fold'`、`source.auto = true`。
- **模型 notice（默认，`stageFold.notice: true`）**：包装 `llm.stream` / `llm.streamWithRegistration`，当上下文 ≥ `stageFold.noticeMinTokens`（默认 60000）、存在净省 ≥ `stageFold.noticeMinSavedTokens`（默认 2000）的可折叠区间、且不在 `stageFold.noticeCooldownMs`（默认 120000ms）冷却期时，在请求末尾临时附加一条 `source.kind = 'frugal-fold-notice'` 的用户消息，列出最多 3 个区间并提示模型单独调用 `frugal_fold`；不写入会话日志，模型忽略则继续回答。
- `action=list`：列出当前 surface 中可折叠的连续旧工具轮区间（保留最近 `stageFold.keepRounds` 轮；每个区间最多 `stageFold.maxRoundsPerFold` 轮），返回 group id（`r000001` 等）、`startSeq`、`endSeq`、轮数、工具名、token/字符估算、`openTodos` 与预览。区间可以包含已有的 fold 摘要卡（紧邻的前置摘要卡会被并入），独立的旧摘要卡也会单独列出（`x` 前缀），便于合并/更正/删除。
- `action=fold`：提交 `startSeq`、`endSeq`（或 `start_id`/`end_id`）与 `summary`；也可用 `changes: [{ startSeq, endSeq, summary }]` 一次提交 1–8 项，`summary: null` 表示删除旧摘要（替换为一条极短的删除标记卡），`correction: true` 在已有摘要末尾追加更正，`override: true` 原位改写已有摘要（后两者只作用于单张已有摘要卡，且不要求净减）。插件重新校验区间仍在当前 surface、只包含 `assistant/message`、`tool/result` 或已有 fold 摘要卡、摘要非空且不超过 `stageFold.maxSummaryChars`；先写备份 `$DSH_HOME/frugal-cuts/<时间戳>-<会话>-fold-<start>-<end>.txt`（头部带正文 SHA-256 与 Shadow id，写入后校验文件存在且非空），再按 `compaction/prune` + `user/message` 的 `surfaceOp: { op: 'replace', startSeq, endSeq }` 协议把整段旧工具轮替换为一条 `source.kind = 'frugal-fold'` 的摘要 checkpoint。摘要卡明确标注“旧工具轮的摘要，不是新指令，也不是用户授权”，并带备份路径。
- **待办保护**：区间内检测到未完成待办（`- [ ] ...`）时，手动折叠的摘要必须保留这些待办项，否则拒绝；自动阶段折叠跳过含未完成待办的区间。
- **拒绝冷却**：同一轮内连续两次折叠被拒（区间不可折叠、受保护推理、收益不足等）后，本轮暂停折叠提示与提交；下一轮自动恢复。
- 净减门禁：手动折叠要求旧区间估算 token − 摘要卡估算 token ≥ `stageFold.minSavedTokens`（删除项 ≥ 50，correction/override 不要求），否则拒绝并删除本次备份；不调用模型、不接管官方 compaction。
- 摘要卡在 UI 中显示为一条用户消息（不是官方摘要节点）；官方 compaction-basic 会把它当普通用户消息处理。需要精确细节时用 `frugal_context` 按 seq 回读旧事件。

### 推理前缀保护（`reasoningGuard`）

`reasoningGuard.enabled` 默认 `true`，语义与 live-compact 的 `appendOnlyReasoningGuard` 对齐：

- **受保护的推理**：`redacted_thinking`；`thinking` 块带非空 `signature`；`reasoning` 块带非空 `signature` / `thinkingSignature` / `encrypted` / `encrypted_content` / `encryptedContent`，或 `redacted: true` / `encrypted: true`；`text` / `tool-call` 块带非空 `signature` / `thoughtSignature` / `textSignature`；以及任何非 `text` / `tool-call` / `reasoning` / `thinking` 块。
- **replayState**：只有 `source.kind = 'model'`、`replayState.response` 为 `pi-ai` v2、API 属于 `anthropic-messages` / `openai-responses` / `azure-openai-responses` / `openai-codex-responses` / `responses` / `magpie-responses`、provider/model 与 source 一致、`blocks` 与 `content` 对齐，且 reasoning 块带 `redacted: true` 或非空 `thinkingSignature` 时才受保护。普通 `reasoning` 文本块、`openai-completions` 的 replayState（如 `thinkingSignature: "reasoning_content"`）不阻止压缩。
- **L2 原地小切**：整轮替换会移除助手消息，因此跳过含受保护推理的轮次；单结果模式只替换 `tool/result`，同样跳过受保护轮次。普通 reasoning 与普通 replayState 不阻止。
- **L3 阶段折叠**：区间内任一助手消息含受保护推理时，该区间不会出现在 `frugal_fold action=list` 中，`fold` 也会拒绝；自动阶段折叠同样跳过受保护区间。普通 reasoning 与普通 replayState 不阻止。
- 设置页“原地小切”区域有“推理前缀保护”开关；关闭后不再做上述检查（不推荐）。

### 回读工具 `frugal_context` 与官方摘要备份

- `frugal_context action=list`：列出当前会话里 Frugal 原地小切、阶段折叠与官方 `compaction/summary` 的可回读记录，以及 `frugal-cuts` 备份数量。
- `action=directory`：输出 `<penro_directory>` 分层目录，按 cut/fold/official 列出可回读的 seq 区间与 `read` 入口。
- `action=read`：按被替换的旧事件 `seq`、官方摘要 `compactionId` 或 `frugal-cuts` 备份 `path` 读取原文/摘要；支持 `offset`/`limit`/`column` 按行/列分页（返回 `[分页：第 a–b 行 / 共 N 行]` 与下一页提示）；`seq` 直接读只追加会话日志中的旧事件，所以分叉会话继承的历史事件也能回读；备份过期后仍可从会话日志读取。
- `action=find`：在旧事件与官方摘要中搜索关键词，返回匹配行号与片段。
- 官方压缩摘要（`compaction/summary`）会由 `session/event` 监听器额外落盘到 `$DSH_HOME/frugal-cuts/official-<compactionId>.json`；`frugal_context` 优先从会话日志读取，日志中找不到时回退到该备份。
- 这是与官方 compaction 的**协作/回读层**；官方摘要仍由 `BasicCompactionEngine` 生成，Frugal 负责备份与回读。

### Penro 期望值经济学与物理刹车（`lib/economics.js`）

- **在线估计器 `SessionEstimators`**：按 assistant usage 观察步长分位（p90），用 Beta-Binomial 维护回读概率 `qOffload`（冷启动 0.10、有效样本上限 20、上限 0.85），回读时把复用周期 `τ` 上调 1.35×（夹在 `[4, 40]`），并在线更新摘要/折叠保留比例（EWMA α=0.3）。
- **期望值门禁**：`evaluateCompressionValue` 用 `benefit = savedTokens × carryFactor × λ` 对比 `cost = 固定压缩成本 + q × 重做成本`；活跃工作期间成本再乘 `activeWorkHysteresis`（默认 1.5）。Frugal 的自动折叠/原地小切是确定性摘要，不调用模型，因此固定成本只计后缀 KV 重写。L2 小切与 L3 自动折叠在原有阈值之外再通过该门禁（`policy.enabled: false` 可关闭）。
- **L4 物理刹车**：`evaluateBraking` 按窗口与输出预留（256K/262K 窗口保留 128K 输出，小窗口按 25% 收缩）和刹车余量（`2×readHardCap`，不超过窗口 35%，覆盖 p90 突发步长）计算有效上限；`tools/post-execute` 在 `totalTokens + outputTokens + 400 > effectiveLimit` 时提前归档新输出（`reason: 'braking'`），避免触发官方大压缩。
- **真实用量计量**：`session/event` 的 `assistant/message.usage` 累计 `inputTokens`/`cacheReadTokens`/`cacheWriteTokens`/`outputTokens`/`steps`；`/frugal/api?session=<id>` 额外返回 `usage`、`estimators` 与 `braking` 快照。`tokensSaved` 仍是字符估算，不是账单。

### 多进程锁、后台 worker、分叉继承与修复工具

- **多进程锁（`lib/lock.js`）**：原地小切与阶段折叠在 `$DSH_HOME/frugal-locks/<session>.lock` 上独占加锁（`wx` 创建，记录 pid/token/时间）；拿不到锁时跳过本次维护并记录 `reason: 'locked'`，持有者退出或超时后自动清理陈旧锁。
- **后台 worker（`lib/worker.js` + `lib/shadow-worker.mjs`）**：Shadow 归档优先在 `worker_threads` 中异步写入，失败或超时回退同步 `archiveShadow`；worker 懒启动、`unref`，插件卸载时 `shutdownWorker`。
- **分叉继承（`lib/inheritance.js`）**：`inheritedInfo` 判断事件是否位于继承前缀（`inheritedEventCount`）；`frugal_context` 在会话日志缺失时按父会话 id 与 seq/区间解析 `frugal-cuts` 备份，`directory` 用 `[inherited]` 标记继承前缀。
- **读取目标路径识别（`lib/read-targets.js`）**：`cat/head/tail/sed -n/grep/rg/awk/jq/Get-Content/Select-String` 等只读命令且操作数为 POSIX/Windows/UNC/相对路径时，按 `read` 的 12K token 阈值归档；重定向写入、`sed -i`、搜索表达式、脚本等不算读取。
- **数值表修订差量（`lib/tables.js`）**：同一会话连续输出同构数值表时，`revisionPreview` 只输出变化的行/单元格（`~ [行] key: 旧 → 新`、`+`、`-`），策略名 `numeric-table-delta`。
- **最近数值工具组保护**：`localCut.protectNumericGroups`（默认开）让最近含数值表的工具轮最多保留窗口 1/8 且不超过 `numericCut.numericKeepMaxTokens`（默认 24000 token），不被小切。
- **subagent 统计**：`session/event` 按 `header.origin === 'subagent'` 累计子代理的 prompt/cacheRead/cacheWrite/output/steps，`/frugal/api` 的 `subagents` 字段返回。
- **repair-v4（`lib/repair-v4.js` + `bin/repair-v4.mjs`）**：删除孤立的 `compaction/prune`、过滤替换事件里不存在的 `sourceEventSeqs`；默认 dry-run，写入前备份 `.bak`。用法：`node bin/repair-v4.mjs [--dry-run] <session.jsonl | sessions-dir>`。
- **Penro 预设矩阵与活跃工作滞回**：`policy.preset` 支持 `latest` / `paper-v1` / `vnext` / `experimental`；`ActiveWorkTracker` 在工具调用/用户新请求时进入 active，连续无工具调用的最终回答或超过滞回步数后退出，活跃期间压缩成本乘 `activeWorkHysteresis`。
- **firstStepPrefix / engineMode**：`policy.firstStepPrefix`（默认关）在首轮请求前插入一条短前缀消息，让后续步骤复用同一前缀缓存；`engineMode` 支持 `auto`（工具轮确定性摘要）/ `local`（纯对话也强制确定性摘要，不调用摘要模型）/ `cloud`（始终走官方模型摘要）。

### 官方 compaction 接管（`FrugalCompactionEngine`）

`cordis.patch.yml` 现在额外挂载 `frugal-compaction` 行（`dsh-frugal/compaction`），接管层位于 `lib/compaction/`：

- 根作用域：`shell.js` 在官方 `compaction-basic` 发布后摘除它，并在同一作用域注册 `FrugalCompactionEngine`；
- 预设作用域：`gate.js` 改写预设加载器的 entry/patch，把 `standard` / `ptc` / `cordis` / `chat` 等预设里的 `compaction-basic` 替换为 `dsh-frugal/compaction`，并重扫已挂载预设；
- `FrugalCompactionEngine` 继承官方 `BasicCompactionEngine`，重写 `compactIfNeeded` 与 `summarize`：在 `pressure` 或 `context-overflow` 触发时，若上下文 ≥ 48000 token（或已溢出），先尝试自动阶段折叠，再调用一次 L2 原地小切（默认 `keepRounds=3`、`maxPerRun=6`、`reasoningGuard` 开启），最后交给 `super.compactIfNeeded`。`summarize` 在调用官方摘要器前先把原始输入存入 Shadow（`kind: 'official-raw'`）；对工具轮为主的输入返回确定性抽取式摘要（`provider: 'frugal'`、`model: 'frugal-extract'`，保留用户请求、助手结论、工具结果摘要与错误线索，不调用模型）；纯对话输入仍调用官方 `BasicCompactionEngine.summarize`。输入估算超过窗口 82% 时先 `preSlimCompactionInput` 裁剪到窗口一半以内（最多 120000 token）；上游报超窗且尚未瘦身时，用 64000 token 预算再试一次。`frugal-compaction` 配置 `deterministicSummary: false` 可关闭确定性摘要，`summaryProvider` / `summaryModel` 可指定官方摘要路由（留空跟随宿主）。
- 接管层改编自 dsh-live-compact 1.3.0（MIT，Copyright (c) 2026 Merkyor），详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。`frugal_context action=list` 会显示当前压缩引擎名称，便于确认接管是否生效。
- 若接管失败，`shell.js` 会回退到官方 `BasicCompactionEngine` 或不可用占位，不会让会话失去压缩能力。

### Shadow 安全层（`lib/shadow.js`）

- 内容寻址的不可变归档：`$DSH_HOME/frugal-shadow/<sha256>.txt`，归档 ID 即原文 SHA-256；同一内容重复归档复用已有文件，不覆盖。
- 原子写入：先写临时文件再 `rename`；元数据 sidecar `<sha256>.json` 记录 `kind`、`sessionId`、`seqs`、长度与创建时间。
- 读取校验：`readShadow(idOrPath)` 重新计算 SHA-256，与 ID 不一致返回 `hash-mismatch`；`realpath` 必须位于 `frugal-shadow` 目录内，否则返回 `outside-shadow`（拒绝符号链接/路径穿越）。
- 原地小切、整轮小切与阶段折叠的备份头部都带 `# SHA-256:` 与 `# Shadow:`；`frugal_context action=read` 支持 `shadow=<id>` 读取并校验，按 `path` 读取备份时也会校验头部 SHA-256 与 Shadow 是否存在。
- **保留/轮转**：`shadow.retentionDays`（默认 7）、`shadow.maxFiles`（默认 500）、`shadow.maxBytes`（默认 0 不限）控制清理；启动时与每小时维护时调用 `pruneShadow`，删除过期/超量归档并清理失去 `.txt` 的孤儿 sidecar。

### Web 遥测 dock

客户端在 `conversation.composer.dock` 注册一个只读小条（id `frugal`，order 2），每 5 秒读取 `/frugal/api?session=<当前会话>`。默认折叠成“节俭 ▸”，点击展开为“节俭 ▾ · 上下文 264K · 缓存 97.6% · L1 12 · L2 3 · L3 1 · 省 1.76M”，展开状态记在 `localStorage` 的 `dsh-frugal-dock-open`：上下文 token 与缓存命中率来自最近一次 `assistant/message` 的 usage（`/frugal/api` 的 `live` 字段），L1/L2/L3 分层计数来自 `layers` 字段，少送入字符来自 Frugal 自身统计；折叠、原地小切（含轮中）、阶段折叠的完整次数与精确字符数放在悬停 tooltip 里。它不是 Token 账单；接口不可用时保持静默。

### 会话控制持久化、分层统计与决策日志

- **会话状态持久化**：`/frugal pause|resume`、`/frugal <mode>`、`/frugal budget <n>` 会写入 `$DSH_HOME/frugal-sessions/<sessionId>.json`（`mode`、`budget`、`paused`），重载后继续生效；`/frugal reset` 清除持久化状态。`preloadSessionStates` 在启动时预加载最近 200 个会话。
- **分层统计**：`/frugal/api` 返回 `layers.l1`（入站归档次数/少送入字符）、`layers.l2`（原地小切）、`layers.l3`（阶段折叠）；`stats` 里新增 `l1Folds` / `l1SavedChars`。
- **决策日志**：L1/L2/L3/官方压缩的关键决策追加到 `$DSH_HOME/frugal-decisions.jsonl`（`layer`、`action`、`reason`、`originalChars`、`finalChars`、`savedTokens` 等），写入失败不影响主流程。

### Project Context Cache（项目上下文缓存）

通过 `project_context` 工具使用，按项目根目录持久化到 `$DSH_HOME/frugal-projects/<项目路径 hash>/state.json`，跨会话复用。缓存的是索引、hash 与已确认知识，不缓存旧代码全文。项目路径规范化使用 SHA-1 目录键，文件内容指纹使用 SHA-256。

| action | 作用 |
|---|---|
| `get`（默认） | 读取项目上下文；缓存不存在则首次建索引；每次按磁盘内容 SHA-256 校验，文件变化则重建依赖图并失效受影响摘要；敏感路径与疑似含凭据的文件被排除 |
| `refresh` | 强制重建索引（仍按实际差异报告变化与失效） |
| `dependents` | 传 `files`，返回直接/间接依赖这些文件的文件、相关有效知识与自动失效信息 |
| `remember` | 保存已确认的项目知识 `text`（≤4000 字），可关联 `files`；关联文件或其传递依赖者变化时自动失效；不传 `files` 为项目级摘要，任何项目变化都会失效 |
| `forget` | 传 `id`（或唯一前缀）删除摘要 |

首次工作流（也写进了 `project` 规则）：`get` 建立/读取索引 → 阅读工具返回的入口与核心文件 → `remember` 保存确认过的结构、组件关系和依赖说明。之后：修改哪个功能只读相关文件；涉及公共组件先 `dependents` 查引用；修改完成运行测试并 `remember` 更新说明。

索引内容：目录结构与文件统计、语言分布、入口候选、核心文件、package.json 信息、组件名与所在文件、相对导入依赖边、外部依赖（manifest 与 import 归一化包名）。支持 JS/TS/JSX/TSX、CSS @import、HTML 相对 src/href、Python import/from；其他文件仍记录 hash/大小/语言但不解析语义。默认忽略 `node_modules/dist/build` 等依赖/构建目录（可用 `project.ignoreDirs` 覆盖）；跳过符号链接、junction 与其它非普通文件，受文件数/单文件字节/深度上限约束并明确标记截断。超过 `maxFileBytes` 的文件仍流式计算完整 SHA-256 与元数据（所以同大小、同 mtime 的内容变化也能发现），文本同时做流式凭据扫描；不解析依赖/组件，也不保留内容片段。

失效机制：修改、增加或删除文件都会触发重新校验；`modified/added/removed` 路径及它们（在旧图与新图中）的全部传递 dependents 视为受影响；关联这些文件的知识摘要标记 `stale` 并附原因，不再作为有效知识返回，`outline` 永远按当前索引重建。旧摘要保留在状态文件中仅用于计数/审计，不返回内容给模型作为有效知识。

敏感信息排除：

- **先于读取的路径规则**：排除 `.env` 及 `.env.*`、`*.env`、`.envrc`、`.npmrc`、`.pypirc`、`.netrc`、`.git-credentials`、凭据/密钥命名文件、`*.pem/*.key/*.p12/*.pfx/*.jks/*.keystore/*.crt/*.cer` 等。`.git`、`.dsh`、`.ssh`、`.gnupg`、`.aws`、`.azure`、`.gcloud`、`.kube`、`.docker`、`.terraform`、`.config`、`.npm`、`.secrets` 等目录始终排除，即使用户覆盖 `ignoreDirs`；普通 `node_modules`/构建目录仍由 `ignoreDirs` 控制。
- **可选文件的内容扫描**：对可读文本（不超过 `maxFileBytes` 的整文件，以及超大文件的流式分块并保留跨块重叠）检查私钥/PKIX 头、常见 API Token 前缀、Bearer/Basic 凭据、字面量密钥/密码赋值、带账号密码的连接串。命中后该文件不进入指纹、索引、outline、依赖图或摘要，只增加 `stats.skippedSensitive` 计数；不会把匹配内容写入日志或错误消息。二进制文件只做完整 hash，不解析、不扫描凭据、不持久化内容；超大文本不解析依赖/组件，也不保留内容片段。
- **旧状态与知识**：加载旧状态时移除敏感路径指纹、敏感路径笔记以及旧版误存的凭据文本；下一次保存会从 `state.json` 清除。`remember` 拒绝疑似含凭据的 `text`，也拒绝对敏感/被排除/符号链接文件建立知识关联，并返回不含密钥的通用错误。

一致性与降级：同一进程内按项目状态目录串行化（含不同 `ProjectContextCache` 实例）；跨进程使用带心跳的 `state.lock`，读写经临时文件 + 原子 rename 替换 `state.json`。状态 JSON 损坏、版本/项目 ID/根目录不匹配时会安全重建；非 ENOENT 的读取失败保留原文件、仅在内存返回实时索引并附 `warning`，不会把读取失败当作空缓存覆盖。写入失败时 `get` 返回 `cachePersisted:false` 与警告，`remember`/`forget` 明确拒绝而不谎报已保存；缓存异常只影响 `project_context`，不会改变普通 `read` 等工具的处理。

容量与生命周期：`project.maxProjects`（默认 64）按 `state.json` mtime LRU 限制可再生缓存数量；`project.retentionDays`（默认 30）回收长期未更新的缓存，设为 `0` 可关闭对应规则。回收只在成功写状态后触发，只淘汰**没有有效已确认知识**的缓存，并跳过持有新鲜锁的目录；含有效 `notes` 的项目受保护，因此知识型项目可能使实际目录数超过软上限。无变化命中不重写 `state.json`。注意：`get` 每次仍需读取并 hash 全部纳入索引的文件以保证一致性，命中节省的是模型上下文与重复写盘，不保证磁盘 I/O 为常数。

### 轻量效果统计与「用量明细」联动

`设置 → 节俭纪律（省 Token）` 页面底部只保留联动面板，不再内置完整用量/费用仪表盘：

- **引用「用量明细」**：页面读取 `dsh-token-ledger` 的 `GET /token-ledger/api?days=1`，展示该插件已有的今日花费、平均每步、最贵的一步与缓存命中率摘要；未安装或未启用时只隐藏这些卡片，不影响 Frugal 设置和压缩行为。金额口径由「用量明细」插件负责，Frugal 不采集、不重算、不保存完整 usage，也不估算 API 金额。
- **Frugal 自身效果**：只累计本次插件实际作用过的工具文本输出：`folds`（含 `structured` 结构化次数）、`dedupes`、`originalChars`（原始字符数）、`finalChars`（折叠/去重后送入上下文的字符数）、`savedChars = originalChars - finalChars`、`restores`（豁免的 `read` 工具成功读取 `$DSH_HOME/thrift-spill/` 内原文的次数）、`boosted`（回读后上调阈值并实际折叠的次数）、`cuts` / `cutOriginalChars` / `cutSavedChars`（原地小切次数、被替换文本原字符数、少送入上下文字符数）。
- **估算节省量**：`tokensSaved = round(savedChars / 3)` 只是按约 3 字符/Token 描述少送入上下文的规模，不是真实 usage，不是真实 API 费用，也不代表任务成功率变化。
- 不再内置：会话日志 usage 扫描、`tool/call` 统计、价格表、CNY/USD 折算、按会话/按任务成本报告、成本仪表盘和 `pricing.*` 配置解析。旧 `pricing` 配置会被安全忽略，不导致启动失败。

### 轻量统计落盘 v2

`$DSH_HOME/frugal-stats.json` 保留 version 2，只写 Frugal 自身效果指标，兼容读取 v1 及旧 v2：

```json
{
  "version": 2,
  "updatedAt": "ISO 时间",
  "totals": { "folds": 0, "dedupes": 0, "structured": 0, "restores": 0, "boosted": 0, "cuts": 0, "cutOriginalChars": 0, "cutSavedChars": 0, "originalChars": 0, "finalChars": 0, "savedChars": 0 },
  "sessions": [["session-id", { "…同上": 0 }]]
}
```

- 每次非豁免工具文本输出累加原始/最终字符（未低于阈值时两者相等、节省为 0）；折叠计 `folds`、结构化另计 `structured`、去重计 `dedupes`、恢复计 `restores`、回读感知上调阈值后的实际折叠另计 `boosted`；原地小切单独计 `cuts`、`cutOriginalChars`、`cutSavedChars`，其中轮中切另计 `midCuts`；阶段折叠单独计 `stageFolds`、`stageFoldOriginalChars`、`stageFoldSavedChars`；都不混入入站折叠的 `originalChars/finalChars`。
- `restores` 只在 `read` 工具成功读取 `$DSH_HOME/thrift-spill/` 内落盘文件时加一；旧统计缺字段按 0。
- v1 只有 `chars`（即 savedChars），迁移为 legacy `originalChars = savedChars`、`savedChars`，`finalChars=0`；旧 v2 中的 `outputs`、`days`、`chars` 别名只做读取兼容，下一次写入不再保存。旧数据原始/折叠后字符不可还原。
- 进程内多实例共享计数；2 秒防抖写盘，卸载时 flush；重启不清零。会话明细持久化最近 100 个（按 `savedChars` 排序）。

### `/frugal` 命令

```
/frugal                          查看当前档位、规则数、本会话是否暂停及折叠/去重/结构化/原文恢复/原地小切统计
/frugal off|lean|task|strict|adaptive
/frugal budget 300               本会话回答控制在 300 字以内
/frugal pause                    暂停本会话折叠与去重（工具输出保持原样）
/frugal resume                   恢复本会话折叠与去重
/frugal reset                    清除本会话临时设置，恢复插件配置
```

### `project_context` 工具

见上文「Project Context Cache」。工具全局注册，可在设置关闭 `project.enabled`；省略 `project` 时使用当前执行 host/会话工作目录。

## 安装与启用

Desktop：把本目录放进任意位置，在插件管理里添加这个目录，或执行：

```sh
dsh plugin --profile <profile> add /path/to/dsh-frugal
```

本地目录安装/符号链接后修改源码，可在插件管理/配置层重新启用，或使用工作区刷新；`client.js` 改动需要页面刷新/重新加载 Client bundle。`project_context` 等新增 Host 能力需要插件重载后在新步骤生效。**已打开页面刷新一次**后看到新版设置页和底部联动面板。

也可以从 GitHub 安装上游版本：

```sh
dsh plugin --profile <profile> add github:LohriX/dsh-frugal
```

## 配置（`cordis.patch.yml` 的 `frugal` 行）

| 字段 | 默认 | 说明 |
|---|---|---|
| `mode` | `lean` | `off` / `lean` / `task` / `strict` / `adaptive` |
| `language` | `zh` | 注入规则的文案语言 |
| `answerBudgetChars` | `0` | 回答字数上限，`0` 不限制 |
| `rules.<id>` | 除 `evidence`/`fresh` 外为 `true` | 13 条规则布尔值，含 `project` |
| `folding.enabled` | `true` | 是否折叠超长工具输出（含失败输出安全折叠） |
| `folding.structured` | `true` | 是否启用结构化策略；关闭后全部回退行级折叠 |
| `folding.maxToolChars` | `12000` | 折叠阈值；adaptive/task 按策略调整 |
| `folding.headLines` | `40` | 行级折叠保留开头行数 |
| `folding.tailLines` | `16` | 行级折叠保留结尾行数 |
| `folding.maxErrorLines` | `30` | 行级折叠保留错误/警告行上限；错误安全折叠/adaptive 另有策略 |
| `folding.readbackAdaptive` | `true` | 回读感知：模型读回落盘原文后，临时上调同会话同工具/类型的折叠阈值 |
| `folding.readbackWindowSec` | `300` | 回读后阈值上调的生效窗口（10–3600 秒） |
| `folding.readbackMaxBoost` | `2` | 回读后阈值最大倍数（1–4；1 次回读约为一半提升，2 次及以上为完整倍数） |
| `folding.exemptTools` | `read, todo_write, update_goal, ask_user_question` | 不折叠、不去重、不计输出的工具 |
| `dedupe.enabled` | `false` | 是否启用重复输出去重（adaptive 部分任务强制关；task 强制关） |
| `dedupe.windowSec` | `90` | 去重窗口（秒），`0` 关闭 |
| `spill.retentionDays` | `7` | 落盘原文保留天数，`0` 不限 |
| `spill.maxFiles` | `500` | 落盘原文最多保留文件数，`0` 不限 |
| `project.enabled` | `true` | 是否启用 Project Context Cache 工具 |
| `project.maxFiles` | `3000` | 最多索引文件数（1–20000） |
| `project.maxFileBytes` | `524288` | 单文件内容解析与凭据扫描上限字节；超过上限仍计算完整 SHA-256 和元数据，但不解析 |
| `project.maxDepth` | `12` | 最大目录深度 |
| `project.ignoreDirs` | 常见构建/依赖目录 | 可配置忽略的目录名列表；设置页逗号分隔编辑。始终排除的敏感目录不受其覆盖 |
| `project.maxProjects` | `64` | 可再生缓存目录软上限（0–1000，0 不限）；按状态更新时间 LRU 回收，含有效知识的缓存受保护 |
| `project.retentionDays` | `30` | 无有效知识缓存的最长未更新天数（0–3650，0 不限） |
| `ingress.enabled` | `true` | 是否启用 L1 入站归档（工具结果进入上下文前归档为短预览 + 落盘指针） |
| `ingress.previewChars` | `4000` | 入站归档预览的最大字符数（400–20000） |
| `ingress.minChars` | `12000` | 普通工具输出超过多少字符才归档（1000–1000000）；实际阈值取它与当前档位 `folding.maxToolChars` 的较大值 |
| `ingress.readMaxChars` | `36000` | `read` 输出超过多少字符才归档（1000–2000000），即使 `read` 在 `folding.exemptTools` 中 |
| `ingress.largeChars` | `200000` | 超过多少字符的输出总是归档（10000–5000000） |
| `ingress.dynamic` | `true` | 普通工具阈值按费率/上下文/回读历史动态估算；`false` 退回固定字符阈值 |
| `ingress.economics.rates` | `[1, 0.1, 4]` | 输入/缓存读/输出相对费率 |
| `ingress.economics.cacheWriteMultiplier` | `1` | 缓存写入成本倍率（0.1–10） |
| `ingress.economics.readHardCapTokens` | `12000` | 动态阈值上限（token） |
| `ingress.economics.bashHardCapTokens` | `4000` | 非 read 工具的动态阈值上限（token，约 12000 字符） |
| `ingress.economics.previewTokens` | `1000` | 预览 token 估算（动态阈值下限为 2×） |
| `ingress.economics.carrySteps` | `2` | 后续 carry 步数估计 |
| `ingress.economics.qOffload` | `0.5` | 初始回读概率 |
| `ingress.economics.minQ` / `maxQ` | `0.05` / `0.95` | 回读概率夹取范围 |
| `ingress.economics.qReadbackStep` | `0.1` | 每次回读提高 qOffload 的幅度 |
| `ingress.economics.qDecayStep` | `0.02` | 每步未回读降低 qOffload 的幅度 |
| `ingress.exemptTools` | 见上 | 不参与入站归档的工具名列表 |
| `localCut.enabled` | `true` | 是否启用 L2 原地小切（历史工具轮压缩） |
| `localCut.wholeTurn` | `true` | 整轮替换为一张 `user/message` 卡片；`false` 回退为只替换单个 `tool/result` |
| `localCut.keepRounds` | `3` | 保留最近多少轮完整工具结果不动（2–20） |
| `localCut.minTokens` | `20000` | 会话上下文达到该 token 数才尝试原地小切（1000–1000000） |
| `localCut.minResultChars` | `2000` | 单个工具结果文本至少多少字符才作为候选（500–200000） |
| `localCut.maxCardChars` | `900` | 替换卡片的最大字符数（200–8000） |
| `localCut.minSavedChars` | `800` | 至少少送入多少字符才替换（100–100000） |
| `localCut.maxPerRun` | `12` | 每次空闲维护最多切几个结果（1–50） |
| `localCut.chunkMin` | `500` | 分块预计净省低于该 token 数则跳过（0–1000000） |
| `localCut.chunkMax` | `32000` | 每个整轮分块的最大 token 数（1–1000000） |
| `localCut.pointerTokens` | `0` | 超过该 token 的整轮只保留指针卡；0 关闭 |
| `localCut.turnEndMinGain` | `0` | 空闲/轮末批次总预计净省门槛（0 关闭） |
| `localCut.keepRoundTokens` | `8000` | 额外保留最近轮次直到累计 token 达到该值；0 关闭 |
| `localCut.bigGate` | `650000` | 上下文达到该 token 后停止本地小切，交给官方压缩 |
| `localCut.cooldownMs` | `0` | 官方压缩后跳过本地小切的毫秒数 |
| `localCut.midTurn.enabled` | `true` | 是否启用轮中小切（完整工具步之后、下一步开始前） |
| `localCut.midTurn.minTokens` | `48000` | 轮中上下文达到该 token 数才尝试（1000–1000000） |
| `localCut.midTurn.maxPerTurn` | `20` | 每轮最多切几个结果（1–20） |
| `localCut.midTurn.stepGap` | `1` | 两次轮中小切至少间隔几个工具步（1–20） |
| `localCut.midTurn.maxPerRun` | `12` | 每次轮中维护最多切几个结果（1–50） |
| `localCut.retentionDays` | `7` | 小切备份保留天数，`0` 不限 |
| `localCut.maxFiles` | `500` | 小切备份最多保留文件数，`0` 不限 |
| `localCut.standDownForLiveCompact` | `true` | 检测到 live-compact 工具或引擎时自动让位 |
| `stageFold.enabled` | `true` | 是否启用 L3 阶段折叠（自动 + 模型按需调用 `frugal_fold`） |
| `stageFold.auto` | `true` | 空闲时按经济学门槛自动折叠最旧的连续工具轮 |
| `stageFold.autoMinTokens` | `60000` | 自动阶段折叠的上下文 token 门槛（1000–1000000） |
| `stageFold.autoMinSavedTokens` | `2000` | 自动阶段折叠至少净省多少估算 token（50–1000000） |
| `stageFold.autoMaxPerRun` | `1` | 每次空闲最多自动折叠几个区间（1–20） |
| `stageFold.autoCooldownMs` | `60000` | 同一会话两次自动折叠的最小间隔毫秒（0–3600000） |
| `stageFold.notice` | `false` | 是否在请求末尾临时附加 fold notice 提示模型调用 `frugal_fold`（默认关闭，避免模型不调用时浪费 token） |
| `stageFold.noticeMinTokens` | `60000` | 发送 fold notice 的上下文 token 门槛（1000–1000000） |
| `stageFold.noticeMinSavedTokens` | `2000` | fold notice 只列出净省至少多少估算 token 的区间（50–1000000） |
| `stageFold.noticeCooldownMs` | `120000` | 同一会话两次 fold notice 的最小间隔毫秒（0–3600000） |
| `frugal-compaction.deterministicSummary` | `true` | 官方 compaction 对工具轮为主的输入使用确定性抽取式摘要；`false` 交回官方 LLM 摘要器 |
| `frugal-compaction.summaryProvider` | 空 | 官方摘要使用的 provider（留空跟随宿主） |
| `frugal-compaction.summaryModel` | 空 | 官方摘要使用的 model（留空跟随宿主） |
| `shadow.retentionDays` | `7` | Shadow 归档保留天数（0 不限） |
| `shadow.maxFiles` | `500` | Shadow 归档最多保留文件数（0 不限） |
| `shadow.maxBytes` | `0` | Shadow 归档总字节上限（0 不限） |
| `stageFold.keepRounds` | `3` | 阶段折叠保留最近多少轮完整工具轮（1–20） |
| `stageFold.maxRoundsPerFold` | `8` | 每个可折叠区间最多包含多少轮（1–30） |
| `stageFold.minSavedTokens` | `300` | 阶段折叠至少净省多少估算 token 才替换（50–100000） |
| `stageFold.maxSummaryChars` | `4000` | 模型提交的摘要最大字符数（200–20000） |
| `reasoningGuard.enabled` | `true` | 推理前缀保护：与 live-compact 对齐，只跳过含加密/签名/redacted 推理或绑定 API 签名 replayState 的轮次/区间；普通 reasoning 与 openai-completions replayState 不阻止 |

设置页修改经 `configEditor.edit` 写回并触发插件重载；没有配置编辑服务的 profile 返回 409，仍需直接编辑 `cordis.patch.yml`。

已移除 `pricing.*` 配置解析；旧配置中已有的 `pricing` 字段不参与计算也不会导致启动失败，可自行清理。

## HTTP 接口

- `GET /frugal/api`：当前设置、规则元数据、轻量效果统计与 `canEdit`。`stats` 包含 `folds/dedupes/structured/restores/boosted/cuts/cutOriginalChars/cutSavedChars/originalChars/finalChars/savedChars`、计算字段 `tokensSaved` 与 `cutTokensSaved`（约 3 字符/Token 估算）与 API 兼容别名 `chars = savedChars`、`sessions`（每会话同口径）、`persisted`；携带 `?session=<id>` 时附带该会话累计与 `live`（最近一次 `assistant/message` 的 `contextTokens`、`promptTokens`、`cacheReadTokens`、`cacheHitRate`、`at`）。旧的 `?dashboard=1`、`?range=` 参数已移除；携带时不会报错，只返回普通轻量 API，不再含 `dashboard`、`pricing`、任务成本或会话费用。
- `POST /frugal/api`：`{ "settings": { ... } }`，嵌套字段（rules/folding/dedupe/spill/project/ingress/localCut/stageFold）与服务端当前值合并后再规范化、经 `configEditor` 校验并写回。请求体上限 128 KiB。旧客户端传入的 `pricing` 被忽略，不再写入规范化设置。

## 数据文件

- `$DSH_HOME/frugal-stats.json`：v2 轻量效果统计（兼容 v1 与旧 v2 的额外字段；只写 Frugal 自身指标）。
- `$DSH_HOME/thrift-spill/<时间戳>-<callId>.txt`：折叠/入站归档前全文缓存，按保留策略清理；不是历史。
- `$DSH_HOME/frugal-cuts/<时间戳>-<会话>-<事件序号>-<序号>.txt`：原地小切前的工具结果全文备份（含工具名、调用 ID、原事件序号、正文 SHA-256），按 `localCut.retentionDays` / `localCut.maxFiles` 清理；卡片里带路径，可用 `read` 按行读回。整轮备份名为 `...-round-<start>-<end>-<序号>.txt`，阶段折叠备份名为 `...-fold-<start>-<end>.txt`，头部同样带 SHA-256。
- `$DSH_HOME/frugal-shadow/<sha256>.txt` + `<sha256>.json`：Shadow 内容寻址归档与元数据 sidecar，按 `shadow.retentionDays` / `shadow.maxFiles` / `shadow.maxBytes` 轮转清理。
- `$DSH_HOME/frugal-sessions/<sessionId>.json`：会话级控制状态（mode/budget/paused），重载后继续生效。
- `$DSH_HOME/frugal-decisions.jsonl`：L1/L2/L3/官方压缩的决策日志（追加写入，best-effort）。
- `$DSH_HOME/frugal-projects/<sha1(项目路径)>/state.json`：该项目索引、SHA-256 文件指纹、依赖图、有效/失效知识摘要；同目录下 `state.lock` 为跨进程短锁、`*.tmp` 为原子写入临时文件（异常时清理）。

## 已知限制

- Frugal 不再提供 Token/API 费用统计、价格表或成本仪表盘；设置页今日花费、平均每步、最贵一步与缓存命中摘要直接引用独立的「用量明细」插件（`dsh-token-ledger`），其可用性与口径由该插件负责；未安装时联动卡片降级为提示。
- Frugal 的 `tokensSaved` 只是 `round(savedChars / 3)` 的上下文规模估算，不是真实 usage、API 费用或账单节省，也不能证明任务成功率提升。
- 旧版统计迁移后原始/最终字符不可还原；新格式只对之后处理的输出精确累加原始/最终字符。
- 项目索引为启发式静态分析（正则识别 import、组件、入口等），不做完整 AST/类型解析；别名导入/动态 require/模板拼接路径可能漏边；只解析不超过 `maxFileBytes` 的文本内容，超过上限或二进制文件仅计算完整 SHA-256、不解析（超大文本会流式扫描凭据）。敏感信息检测是保守启发式：可能误排除含密钥样式示例的测试/文档，也无法保证识别所有编码、混淆、跨分块边界或自定义格式的凭据；不要把缓存视为安全审计或秘密存储的替代品。`remember` 的敏感文本检查同样可能误拒无害示例，被拒绝时请删除凭据样式内容后重试。
- 项目知识失效是保守的：关联文件或其传递依赖者变化、或项目级摘要遇任何变化即标记 stale；需 agent 重新阅读并用 `remember` 更新。插件不能强制模型遵守规则或保证摘要在语义上永远正确。
- 结构化折叠不保留原始全量文本在上下文内，全文在落盘文件；模型必须按需读回验证。各策略预算约束下可能进一步裁剪并在摘要中说明。
- 失败输出安全折叠不会修改未超过阈值的错误；超长错误仍可能舍弃部分重复行/内部帧，原文在落盘文件，需读回核对。
- 去重窗口只在内存，插件重载后清空；统计仍落盘。任务模式/adaptive 保守任务强制关去重。
- 回读感知与暂停状态只在内存：重载后清空；回读只按同会话、同工具/输出类型关联，跨会话读取或归因表超过 2000 条被淘汰后不触发上调；上调只提高后续折叠阈值，不会把已折叠内容重新送回上下文。
- 入站归档是 L1：在工具结果进入上下文前归档为短预览 + 落盘指针；普通工具阈值按费率/上下文规模/回读历史动态估算（`ingress.dynamic`，可关闭），动态模式不再叠加 4K token 下限；`read` 使用独立的 `readMaxChars`；读取 `thrift-spill` 原文时跳过。`lib/penro.js` 提供 `SessionEstimators`（τ、q、步长分位、摘要/折叠保留比例在线估计）与期望值门禁，L2/L3 的自动决策会按净收益过滤；`shouldOffloadMeasuredIngress` 已接入非 read 工具，`qDecayStep` 每步衰减；read/PTC 分类是启发式（`read`、`presentationMeta`、`run_code` 全读取子调用），不是 live-compact 的完整 read-targets/PTC 调度。原地小切是 L2：在 agent 空闲或轮中（完整工具步之后）运行，默认把当前 surface 中完整配对的旧工具轮整体替换为一张 `user/message` 卡片；支持 `chunkMin/chunkMax` 分块、`pointerTokens` 指针卡、`keepRoundTokens`、`bigGate`、`turnEndMinGain`、`cooldownMs`；含错误结果、非文本块或受保护推理的轮次回退为单结果替换（或跳过）。不处理图片等非文本块，不跨用户/系统消息。阶段折叠是 L3：空闲时按经济学门槛自动折叠最旧的连续工具轮（确定性摘要，不调用模型），模型也可通过 `frugal_fold` 提交摘要；支持 group id、`start_id/end_id`、临时 fold notice、跨段摘要合并、`summary:null` 删除、`correction`/`override`、待办保护与同轮两次拒绝冷却；notice 在宿主 `@deepseek-ai/dsh-llm` 的 helper 不可用时退回普通 user 消息。Shadow 安全层提供内容寻址不可变归档、SHA-256 哈希身份、读取校验、目录 ACL 与 `retentionDays/maxFiles/maxBytes` 轮转；它是精简实现，不是 live-compact 197KB Shadow 的逐行移植（没有其完整的多进程锁/审计/分叉继承/结构视图）。官方 compaction 由 `FrugalCompactionEngine` 接管：`summarize` 在调用官方摘要器前把原始输入存入 Shadow，对工具轮为主的输入返回确定性抽取式摘要（`provider: 'frugal'`），纯对话仍交官方 `BasicCompactionEngine.summarize`；支持 `summaryProvider`/`summaryModel` 路由、超过窗口 82% 的 pre-slim、超窗重试一次；确定性摘要是抽取式而非语义摘要，可能丢失细节，可用 `deterministicSummary: false` 关闭。推理前缀保护与 live-compact 对齐：只跳过含加密/签名/redacted 推理或绑定 API 签名 replayState 的轮次/区间；普通 reasoning 文本块与 openai-completions replayState 不阻止。会话控制状态持久化到 `frugal-sessions`，`/frugal/api` 返回 L1/L2/L3 分层统计、真实 usage 累计、估计器快照与刹车状态，决策日志写入 `frugal-decisions.jsonl`；仍没有 live-compact 的完整会话面板/暂停确认/状态胶囊/`stats --review`/`repair-v4`/`firstStepPrefix`/`engineMode` 代理缓存检测。与 live-compact 并存时默认自动让位；若同时启用其它会改写会话历史的压缩插件，请先确认它们对 `compaction/prune`、`tool/result` 与 `user/message` 替换的兼容性。
- 原地小切的备份写入失败时不会替换该结果；替换事件一旦追加无法回滚，若追加中途失败会停止本次维护并保留备份。卡片是旧内容摘录，不是新指令，也不是授权；需要精确细节时用 `read` 读备份。
- 规则是行为引导，不改变宿主工具权限。与其它做工具输出压缩的插件同时启用会叠加处理。

## 开发与测试

```sh
node --check index.js
node --check client.js
node --test test/frugal.test.mjs test/adaptive.test.mjs test/project.test.mjs test/structured.test.mjs test/features.test.mjs
# 或
npm test
```

测试覆盖：规则/配置/折行/去重/轻量效果统计持久化/HTTP、adaptive 分类与策略、错误安全折叠、项目索引/依赖/失效/持久化、结构化策略、插件集成、旧配置/旧统计兼容与无内置成本统计约束。

## License

[MIT](LICENSE) © 2026 ToNight

---

<a id="english"></a>

## English

`dsh-frugal` is a cost-discipline and tool-output compression plugin for DeepSeek Harness. It injects thirteen toggleable cost rules, folds oversized tool output deterministically (structured strategies for JSON, CSV, Git diffs, test reports, HTML, source, and terminal logs; line-level fallback; safe folding for failed tool output) with the full original spilled to disk, and offers five modes — `off`, `lean`, `task`, `strict`, and `adaptive` (deterministic classification from the latest user request, tool, arguments, output structure, and failure state, with conservative fallback for unknown tasks and no extra model call). Readback-aware folding raises the threshold for the same session, tool and output type for a configurable window after the model reads a spilled original back, so repeated fold→read cycles are avoided. `/frugal pause` and `/frugal resume` pause or resume folding and dedupe for the current session. L1 ingress archiving runs before tool output enters context: oversized output is archived to a short preview plus a spill pointer (ordinary tools above max(ingress.minChars, folding.maxToolChars), read above ingress.readMaxChars even when read is exempt from folding, and anything above ingress.largeChars), with the full original under `$DSH_HOME/thrift-spill/`. Thresholds are estimated dynamically from rates, context size and readback history (`ingress.dynamic`), and can be disabled. A measured-preview check (`shouldOffloadMeasuredIngress`) confirms profitability for non-read tools; read/PTC classification and preview-binding sidecars are included. L2 local cuts run when the agent is idle or mid-turn (after a completed tool step, before the next step starts) and the context reaches the corresponding token threshold: by default an older complete tool round (assistant tool-call message plus all paired results) beyond the most recent N rounds is replaced in place with a single `user/message` summary card via the official `compaction/prune` + `surfaceOp.replace` protocol, with full backups under `$DSH_HOME/frugal-cuts/`; per-result replacement remains available as a fallback (`localCut.wholeTurn: false`); chunking and turn-end controls (`chunkMin/chunkMax`, `pointerTokens`, `keepRoundTokens`, `bigGate`, `turnEndMinGain`, `cooldownMs`) are supported; mid-turn cuts are bounded per turn and spaced by a step gap, no model call is made, and the plugin stands down while live-compact is active. L3 stage folding runs automatically on idle when the economics pass (net token saving >= max(autoMinSavedTokens, 1% of the range, 256), with a cooldown), and the model can also call `frugal_fold` to replace old complete tool rounds with a summary checkpoint; a temporary fold notice is appended to the request when folding is worthwhile, and `frugal_fold` supports cross-segment summary merging and `summary:null` deletion, group ids, `start_id/end_id`, todo protection, `correction`/`override`, and a two-rejection per-turn cooldown; the notice falls back to a plain user message when host llm helpers are unavailable; reasoning-prefix protection is aligned with live-compact: only encrypted/signed/redacted reasoning or signed replayState on bound APIs is skipped, while plain reasoning text and openai-completions replayState do not block; `frugal_context` reads back shadowed events, official summaries, backups and Shadow archives (content-addressed SHA-256 identity with read verification, directory ACL and retention/rotation (`shadow.retentionDays/maxFiles/maxBytes`)); official `compaction/summary` events are backed up under `frugal-cuts/`; the plugin also takes over the official compaction provider with `FrugalCompactionEngine` (a `BasicCompactionEngine` subclass that runs a pre-compaction auto fold/L2 local cut before delegating summaries to the official engine; tool-heavy inputs use a deterministic extractive summary instead of the LLM summary, while pure chat still delegates to the official summarizer; raw input is saved to Shadow before official summarization, with pre-slim above 82% of the window, one overflow retry, and optional `summaryProvider`/`summaryModel` routing); and a small telemetry dock below the composer shows live context tokens, cache hit rate, L1/L2/L3 layered counts and per-session Frugal effect counts; session control state persists under `frugal-sessions/` and decisions are logged to `frugal-decisions.jsonl`. A persistent Project Context Cache stores per-project structure, SHA-256 file fingerprints, component/dependency edges, and confirmed notes; changes invalidate affected notes automatically, sensitive paths are skipped before reading, and text is screened for credential patterns before indexing. **Note:** `get` still reads and hashes indexed files on every call for freshness; cache hits avoid model context and state rewrites rather than guaranteeing zero disk I/O. Frugal no longer implements a second Token/API billing system: it records only its own lightweight effects (fold/dedupe/structured/boosted/cut counts, original/final/saved characters, spill restores). The **Settings → Frugal discipline** page links to the separate `dsh-token-ledger` usage-details plugin for today's cost summary and shows Frugal's own effect metrics beside it. `tokensSaved` is only an estimated context-size reduction at about 3 characters per token, not actual usage, a billing statement, or proof of task success. See the Chinese sections above for exact thresholds, configuration, HTTP API, data files, and limitations.
