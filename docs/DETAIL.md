# 节俭纪律 · 实现细节

## 为什么

在同一个会话里做新任务，每一步都在为旧历史付费；把大段终端输出、整页截图、整份导出文件灌进上下文，又会让后续每一步更贵。本插件聚焦工具输出治理与成本纪律：行为规则（系统提示）+ 工具输出治理（结构化/安全折叠、去重、落盘）+ 项目上下文缓存 + Frugal 自身轻量效果统计。完整 Token usage 与 API 费用统计由独立的「用量明细」插件负责，本插件只做仪表盘联动引用，不维护第二套计费系统。

## 行为层

- **13 条可勾选规则**：新增 `project`（首次项目认知、按需读取、查依赖、测试后更新说明），其余 12 条保留。规则文本只随配置与档位变化，是稳定文本，不写入时间戳等每轮变化内容，保护前缀缓存。
- **五档**：`off`、`lean`、`task`、`strict`、`adaptive`。`task` 与 `adaptive` 的策略见下；`strict` 额外要求必要动作与 ≤5 行汇报；`task` 不注入「回答短而有用」且忽略预算。
- **adaptive**：`lib/adaptive.js` 纯函数实现。`agent/pre-step` 从每个 agent 的消息中逆序取最新一条非 `tool_result` 的 `user` 消息（纯工具结果消息跳过，仅内存、不写日志）：有文本则记录，无文本（例如仅图片）则清除旧线索，避免把历史任务或过期任务用于当前分类。`tools/post-execute` 使用最新任务文本、工具名、参数、输出结构与 `isError` 按固定顺序分类：`isError`/`test-report`→Debug；`git-diff`→Git 操作；测试命令/测试任务→Debug；CSV 输出→数据分析；强错误线索→Debug；数据线索→数据分析；普通错误线索→Debug；复杂项目→复杂开发；Git 工具/命令/任务→Git 操作；重构→多文件重构；显式简单问答→简单问答；网页线索/前端文件→网页修改；其余明确源码编辑或未知任务→通用（保守），不再默认当作网页修改。分类不调用模型。保守策略（多文件重构、Debug、Git 操作、复杂开发、通用）的阈值与保留行数取 `max(用户设置, 策略下限)`；精简/适度策略（简单问答、网页修改、数据分析）使用策略固定值。去重：多文件重构、Debug、数据分析、Git 操作、复杂开发、通用强制关，简单问答/网页修改跟随 `dedupe.enabled`。`policyFor` 对未知或原型键安全回退到通用保守策略。

## 工具输出层（`tools/post-execute`）

处理顺序：`next()` 得到 accept 决策 → 跳过有 `decision.value`、无结果、豁免工具、非文本/零字符 → 取会话档位/任务类型/有效折叠与去重 → 错误结果走安全折叠 → 普通结果先去重窗口 → 超阈值时先结构化再回退行级。任何异常都被最外层 catch 捕获并返回原决策。

### 结构化策略（`lib/structured.js`）

`detectOutputType` 按 git-diff → 测试报告 → JSON → HTML → CSV → 源码 → 终端日志/未知排序。识别成功且 `folding.structured` 为真时尝试；`terminal-log` 预算过紧或结果不够短时同样回退 `foldContent`。`foldStructured` 纯函数、确定性、无 I/O；预算约为 `maxChars`，正文 + marker 必须短于原文才采用。

- JSON：解析后生成结构摘要（长度、字段名、类型、数组元素 schema、首尾样例，长字符串截断）。
- CSV：解析引号/换行/分隔符；保留表头、列统计（空值、去重、数值 min/max/均值、IQR 离群计数）与带行号的异常行（畸形、离群、错误/警告）。
- Git diff：每个文件保留路径与 +/- 统计；非生成/源码/小 diff 优先完整保留 hunk；预算不足才裁剪上下文或变更行，并报告裁剪数量。
- 测试报告：汇总、失败名/失败块/断言/关键堆栈；应用代码帧优先；通过明细被省略；超出预算说明省略数量。
- HTML：提取 title、标题、landmark、表单、脚本、样式、图片、链接与缩进 DOM 轮廓；忽略脚本/样式正文。
- 源码：导入、顶层声明签名、错误/警告/TODO/export default 等相关代码线索。
- 终端日志：优先保留错误/警告及邻近上下文（前一行、紧随的堆栈帧）；首尾各保留配置上限内的日志行；时间戳/数字/UUID/hex 归一化后的重复模板 ≥3 次折叠为带次数与原始行范围的摘要；保留原始行号，区分错误/警告/上下文。错误上限与总预算不足时在摘要中说明省略数量，完整原文仍在落盘文件。
- 失败输出（`result.isError`）：由 `lib/error-fold.js` 的 `foldErrorText` 单独处理：头尾 + 归一化错误模式分组 + 重复引用 + 应用/内部关键帧；预算不够时依次裁行宽、头尾行数，最后才减堆栈块，至少保留首个关键堆栈。未匹配错误关键词时保留首尾与中间采样。只有 `isError` 且超过有效阈值才尝试；未超阈值原样返回。

原文：只要进入折叠（含错误折叠），先写 `$DSH_HOME/thrift-spill/<毫秒>-<callId>.txt`，再在结果中插入绝对路径与说明；写盘失败也给出回退说明。启动与每小时按保留策略清理。去重仍只在同一会话、窗口内、前一份未折叠时生效；去重不会用于错误结果。

### 轻量效果统计（Frugal 自身指标）

`shared` 进程级只保存 `totals/sessions`，每个计数器为 `{folds,dedupes,structured,restores,originalChars,finalChars,savedChars}`。每次非豁免工具文本输出累加原始/最终字符（未折叠时两者相等）；实际折叠计 `folds`（结构化另计 `structured`），去重计 `dedupes`。`restores` 在豁免的 `read` 工具非错误地读取 `$DSH_HOME/thrift-spill/` 内路径时加一（`path.resolve` 校验；普通文件读取不计），不改变返回内容。2 秒防抖写 `$DSH_HOME/frugal-stats.json`（version 2，只写 totals/sessions，不再写 `days`、`chars`/`tokensSaved` 等派生或重复字段），卸载时 flush；读取 v1 时把 `chars` 迁移为 savedChars/legacy originalChars，finalChars=0；读取旧 v2 时忽略 `outputs`、`days`、`chars` 等额外字段，下一次写入自然收缩。会话明细最多持久化 100 个。`GET /frugal/api` 返回轻量统计，并临时计算 `tokensSaved = round(savedChars / 3)` 与兼容别名 `chars = savedChars`，两者不落盘，只用于粗估少送入上下文的规模，不是真实 usage、费用或账单节省。

## 项目上下文缓存（`lib/project-cache.js`）

`project_context` 工具（Host 注册）包装 `ProjectContextCache`，按 `root` 的 realpath SHA-1 哈希分目录持久化 `state.json`，同目录 `state.lock` 串行化跨进程写操作，临时文件 + rename 原子替换。

- **扫描与指纹**：先按路径排除始终敏感的目录与文件，再按 ignoreDirs/maxDepth/maxFiles 扫描普通文件并跳过符号链接。≤maxFileBytes 的普通文件读取后计算完整 SHA-256；>maxFileBytes 的文件流式计算完整 SHA-256 与元数据，文本同时做流式凭据扫描（分块保留重叠），仍不解析依赖/组件。所以小文件与超大文件都按内容 hash 判定变化，同大小、同 mtime 的不同内容也会 modified；仅 touch mtime 不失效。二进制（前 8KB 含 NUL）计算 hash 但不解析、不扫描凭据；旧版 40 位 SHA-1 指纹可在加载时与当前 SHA-1 对照，无变化则原摘要保持有效并重写为 SHA-256。超 maxFiles 标记 truncated。
- **敏感排除**：路径规则先于文件内容读取，始终排除 `.git/.dsh/.ssh/.gnupg/.aws/.azure/.gcloud/.kube/.docker/.terraform/.direnv/.vault/.config/.npm/.secrets` 等目录（即使 ignoreDirs 被覆盖），以及 `.env*`、`*.env*`、`.npmrc`、`.pypirc`、`.netrc`、`.git-credentials`、凭据/密钥命名、`*.pem/*.key/*.p12/*.pfx/*.jks/*.keystore/*.crt/*.cer` 等。文本在持久化前检查私钥/PKIX 头、常见 Token 前缀、Bearer/Basic、字面量凭据赋值与带账号密码的 URL；超大文本流式扫描，≤maxFileBytes 的文本整文件扫描。命中则整个文件不进入指纹、解析、outline 或依赖图，只增加 `skippedSensitive` 计数，匹配内容不写日志/错误。二进制与超大文件不保留或解析任何内容片段。加载旧状态会过滤敏感路径指纹/依赖/笔记及凭据样式笔记，并在下一次保存清洗；`remember` 拒绝凭据样式 text 与敏感/被排除/符号链接文件的关联。
- **依赖图**：JS/TS import/export/require/dynamic import、CSS @import、HTML 相对 src/href、Python import/from；解析相对路径扩展名与 index.*；外部/别名导入归一化为外部包名；package.json 的 dependencies/devDependencies/peerDependencies 记录版本。组件为大写开头 function/class/const/let（Vue/Svelte 以文件名记录）。依赖边与反向 dependents 图每次重建。
- **outline**：当前索引的确定性中文结构说明（≤约 6000 字符）：项目名、文件/截断、语言分布、入口候选、核心文件、外部依赖、目录概览、依赖边。入口由 package.json main/module/bin 与常见文件名 index/main/app/server/cli 推测；keyFiles 综合入口、被依赖入度与组件。
- **校验与失效**：`get/status/refresh/dependents/remember/forget` 都先重新扫描并对比上次 hash。变化集合 changed，由旧图与新图的反向依赖得到传递 dependents；受影响集合 = changed ∪ 这些 dependents。active 知识若 `files` 为空（项目级）或与受影响集合相交 → `stale=true`，填 staleAt/staleReason，从 `notes` 移除并计入 `staleNotes`，本次 `invalidated` 列出；被安全排除或凭据扫描拦截的关联摘要以通用原因失效且 `invalidated.files` 不回声敏感路径。重建 outline/索引并写盘；无变化、非 force、无旧指纹迁移/旧状态清洗时不写盘。`remember` 在一次操作内合并“失效更新 + 新摘要”为一次保存，新知识不保存旧文件正文。
- **状态隔离、并发与回退**：`state.json` 必须匹配 `projectId`、`normalizeRootKey(root)` 与版本，否则当损坏缓存重建；同一进程内用模块级 `stateDir` 队列串行化多个缓存实例，跨进程通过 `wx` 创建、5 秒心跳、30 秒陈旧回收的 `state.lock` 串行化，15 秒取锁超时后读操作降级为内存结果。JSON 损坏或身份不匹配自动重建并覆盖；非 ENOENT 的读取失败保留原 `state.json` 不覆盖，返回实时结果与 `warning`、`cachePersisted=false`。写失败时 `get` 安全降级并带警告，`remember`/`forget` 抛通用不可写错误而非假成功。缓存完全不可用（例如 dshHome 是普通文件）不影响普通工具读取，Host 仅把警告并入 `project_context` 的消息。
- **容量与过期**：`maxProjects` 默认 64、`retentionDays` 默认 30，均可设 0 关闭。成功保存后扫描 `frugal-projects` 下 40 位十六进制目录，读取 state mtime 作为最近更新时间；只淘汰没有 active note 的缓存（损坏/无笔记可回收），跳过持有新鲜 `state.lock` 的目录，先回收过期再按 LRU 满足 `maxProjects`。含有效已确认知识的目录受保护，因此容量是软上限。回收失败不影响当前读取。
- **结果**：`get` 返回 root/projectId/firstVisit/refreshed/invalidated/changed/outline/entryPoints/keyFiles/components/externalDependencies/packageInfo/notes/staleNotes/stats/truncated/cachePersisted（可带 warning）；`stats` 新增 `skippedSensitive`（路径排除目录/文件与内容扫描命中条目数，不返回名称）。`dependents` 返回请求 files、direct、transitive、notes、changed/invalidated/cachePersisted（可带 warning）；`remember` 返回 note、notes、linkedDependents、cachePersisted 等；`forget` 返回 removed/notes/staleNotes/cachePersisted。`changed` 列表与 `outline` 不包含敏感文件名或内容。
- **工具包装**：首访明确要求先读核心文件再用 remember 保存确认过的说明；之后提示按需读取、公共组件查 dependents、测试后更新。输出 `message` 为给模型的紧凑说明，同时保留结构化字段。工具在配置关闭时返回提示。

## 轻量联动面板（`client.js`）

- **已移除**：`lib/cost.js` 成本模块、会话日志 usage/`tool/call` 扫描、价格表、CNY/USD 折算、成本报告、`pricing.*` 配置解析、完整成本仪表盘及其测试。`GET /frugal/api` 不再处理 `dashboard`/`range` 分支，旧参数只被忽略并返回普通 API，不再含 `dashboard`、`pricing`、任务成本或会话费用。旧 `pricing` 配置字段由 `resolveConfig` 忽略，旧客户端 POST `pricing` 不会写回规范化设置。
- **联动引用**：设置页底部只保留「和『用量明细』联动」Box，读取独立 `dsh-token-ledger` 插件的 `GET /token-ledger/api?days=1`，展示该插件已有的今日花费、平均每步、最贵一步与缓存命中率摘要。未安装/未启用时 `loadUsage` 捕获错误并把 `usage` 置空，仅显示降级提示；不影响设置加载、保存或压缩流程。金额/费用口径由该插件负责，Frugal 不重算 API 金额。
- **自身效果**：面板另外展示 Frugal 落盘统计 `folds/structured/dedupes/restores/originalChars/finalChars/savedChars`，以及 API 计算的 `tokensSaved = round(savedChars / 3)`；明确标注为约 3 字符/Token 的上下文规模估算，不是实际 API 账单节省。旧 v1/v2 迁移数据若只有 `savedChars` 而 `finalChars=0`，UI 显示“旧版统计仅记录少送入字符，原始/最终不可还原”，不把 0 当作真实最终字符。
- **Client 形态**：`client.js` 仍是单文件 React 工厂；保留设置表单（规则/档位/折叠/去重/Project Context Cache/回答预算）和联动面板，不再含 `PriceEditor`、`Dashboard`、价格/仪表盘样式、价格局部保存状态与请求序号逻辑。保存只提交规范化设置；保存成功后延迟刷新仅更新 `stats/canEdit` 并重新读取用量联动，不覆盖未保存编辑。

## 数据与隐私

不再读取本机会话日志做计费；仅读取项目文件构建 Project Context Cache，并通过本机 HTTP 引用独立「用量明细」插件的已有汇总，不上传网络、不调用外部模型。Frugal 自身效果统计与已确认知识保存在本机 `$DSH_HOME`；落盘输出可能包含工具原始内容，默认 7 天/500 个文件清理，可设为 0 不限。

## 已知限制

- 用量明细联动依赖独立的 `dsh-token-ledger` 插件及其 `/token-ledger/api?days=1` 响应；未安装时仅面板卡片降级。其费用数字不是 Frugal 生成的，也不代表 Frugal 账单节省。
- Frugal 的 `tokensSaved` 是固定 3 字符/Token 的粗估，不是真实 Token usage，不能证明实际 API 费用节省或任务成功率；v1/旧 v2 迁移数据只有 `savedChars`，原始/最终字符不可还原。
- v1 统计迁移后原始/最终字符不可还原。
- 项目索引是启发式静态分析，没有 AST/类型解析；别名/动态路径可能漏依赖；超大文件与二进制只算完整 SHA-256、不做内容解析，超大文本另做流式凭据扫描而二进制不扫描（均不保留内容片段）。凭据检测是保守启发式，可能误排测试/文档示例，也不能保证识别所有编码、混淆、跨分块边界或自定义格式的密钥；`get` 每次仍要读取/hash 纳入索引的文件，命中不保证磁盘 I/O 为常数；含有效知识的缓存不会被容量/过期自动回收，故目录数可超过 `maxProjects`。
- 失效策略保守，可能需要重新阅读/remember；不能强制模型遵守规则。
- 结构化/错误折叠在极端预算下会进一步裁剪并说明；全文在落盘路径，需要证据时读回。
- 去重窗口在内存，重载清空。
