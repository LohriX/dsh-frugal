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
4. **轻量效果统计与联动**：只记录 Frugal 自身造成的折叠/去重/结构化次数、原文字符数、最终字符数、少送入上下文的字符数与原文恢复次数，并据此给出约 3 字符/Token 的规模估算。完整 Token usage、API 费用与会话成本由独立的 `dsh-token-ledger`「用量明细」插件负责，本插件设置页只引用它的今日汇总，不维护第二套计费系统，也不把估算节省量表述为真实账单节省。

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
- **Frugal 自身效果**：只累计本次插件实际作用过的工具文本输出：`folds`（含 `structured` 结构化次数）、`dedupes`、`originalChars`（原始字符数）、`finalChars`（折叠/去重后送入上下文的字符数）、`savedChars = originalChars - finalChars`、`restores`（豁免的 `read` 工具成功读取 `$DSH_HOME/thrift-spill/` 内原文的次数）。
- **估算节省量**：`tokensSaved = round(savedChars / 3)` 只是按约 3 字符/Token 描述少送入上下文的规模，不是真实 usage，不是真实 API 费用，也不代表任务成功率变化。
- 不再内置：会话日志 usage 扫描、`tool/call` 统计、价格表、CNY/USD 折算、按会话/按任务成本报告、成本仪表盘和 `pricing.*` 配置解析。旧 `pricing` 配置会被安全忽略，不导致启动失败。

### 轻量统计落盘 v2

`$DSH_HOME/frugal-stats.json` 保留 version 2，只写 Frugal 自身效果指标，兼容读取 v1 及旧 v2：

```json
{
  "version": 2,
  "updatedAt": "ISO 时间",
  "totals": { "folds": 0, "dedupes": 0, "structured": 0, "restores": 0, "originalChars": 0, "finalChars": 0, "savedChars": 0 },
  "sessions": [["session-id", { "…同上": 0 }]]
}
```

- 每次非豁免工具文本输出累加原始/最终字符（未低于阈值时两者相等、节省为 0）；折叠计 `folds`、结构化另计 `structured`、去重计 `dedupes`、恢复计 `restores`。
- `restores` 只在 `read` 工具成功读取 `$DSH_HOME/thrift-spill/` 内落盘文件时加一；旧统计缺字段按 0。
- v1 只有 `chars`（即 savedChars），迁移为 legacy `originalChars = savedChars`、`savedChars`，`finalChars=0`；旧 v2 中的 `outputs`、`days`、`chars` 别名只做读取兼容，下一次写入不再保存。旧数据原始/折叠后字符不可还原。
- 进程内多实例共享计数；2 秒防抖写盘，卸载时 flush；重启不清零。会话明细持久化最近 100 个（按 `savedChars` 排序）。

### `/frugal` 命令

```
/frugal                          查看当前档位、规则数、本会话折叠/去重/结构化/原文恢复统计
/frugal off|lean|task|strict|adaptive
/frugal budget 300               本会话回答控制在 300 字以内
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

设置页修改经 `configEditor.edit` 写回并触发插件重载；没有配置编辑服务的 profile 返回 409，仍需直接编辑 `cordis.patch.yml`。

已移除 `pricing.*` 配置解析；旧配置中已有的 `pricing` 字段不参与计算也不会导致启动失败，可自行清理。

## HTTP 接口

- `GET /frugal/api`：当前设置、规则元数据、轻量效果统计与 `canEdit`。`stats` 包含 `folds/dedupes/structured/restores/originalChars/finalChars/savedChars`、计算字段 `tokensSaved`（约 3 字符/Token 估算）与 API 兼容别名 `chars = savedChars`、`sessions`（每会话同口径）、`persisted`；携带 `?session=<id>` 时附带该会话累计。旧的 `?dashboard=1`、`?range=` 参数已移除；携带时不会报错，只返回普通轻量 API，不再含 `dashboard`、`pricing`、任务成本或会话费用。
- `POST /frugal/api`：`{ "settings": { ... } }`，嵌套字段（rules/folding/dedupe/spill/project）与服务端当前值合并后再规范化、经 `configEditor` 校验并写回。请求体上限 128 KiB。旧客户端传入的 `pricing` 被忽略，不再写入规范化设置。

## 数据文件

- `$DSH_HOME/frugal-stats.json`：v2 轻量效果统计（兼容 v1 与旧 v2 的额外字段；只写 Frugal 自身指标）。
- `$DSH_HOME/thrift-spill/<时间戳>-<callId>.txt`：折叠前全文缓存，按保留策略清理；不是历史。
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

`dsh-frugal` is a cost-discipline and tool-output compression plugin for DeepSeek Harness. It injects thirteen toggleable cost rules, folds oversized tool output deterministically (structured strategies for JSON, CSV, Git diffs, test reports, HTML, source, and terminal logs; line-level fallback; safe folding for failed tool output) with the full original spilled to disk, and offers five modes — `off`, `lean`, `task`, `strict`, and `adaptive` (deterministic classification from the latest user request, tool, arguments, output structure, and failure state, with conservative fallback for unknown tasks and no extra model call). A persistent Project Context Cache stores per-project structure, SHA-256 file fingerprints, component/dependency edges, and confirmed notes; changes invalidate affected notes automatically, sensitive paths are skipped before reading, and text is screened for credential patterns before indexing. **Note:** `get` still reads and hashes indexed files on every call for freshness; cache hits avoid model context and state rewrites rather than guaranteeing zero disk I/O. Frugal no longer implements a second Token/API billing system: it records only its own lightweight effects (fold/dedupe/structured counts, original/final/saved characters, spill restores). The **Settings → Frugal discipline** page links to the separate `dsh-token-ledger` usage-details plugin for today's cost summary and shows Frugal's own effect metrics beside it. `tokensSaved` is only an estimated context-size reduction at about 3 characters per token, not actual usage, a billing statement, or proof of task success. See the Chinese sections above for exact thresholds, configuration, HTTP API, data files, and limitations.
