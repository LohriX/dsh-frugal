# 节俭纪律 · 实现细节

## 为什么

在同一个会话里做新任务，每一步都在为旧历史付费；把大段终端输出、整页截图、整份导出文件灌进上下文，又会让后续每一步更贵。本插件聚焦工具输出治理与成本纪律：行为规则（系统提示）+ 工具输出治理（结构化/安全折叠、去重、落盘）+ 项目上下文缓存 + Frugal 自身轻量效果统计。完整 Token usage 与 API 费用统计由独立的「用量明细」插件负责，本插件只做仪表盘联动引用，不维护第二套计费系统。

## 行为层

- **13 条可勾选规则**：新增 `project`（首次项目认知、按需读取、查依赖、测试后更新说明），其余 12 条保留。规则文本只随配置与档位变化，是稳定文本，不写入时间戳等每轮变化内容，保护前缀缓存。
- **五档**：`off`、`lean`、`task`、`strict`、`adaptive`。`task` 与 `adaptive` 的策略见下；`strict` 额外要求必要动作与 ≤5 行汇报；`task` 不注入「回答短而有用」且忽略预算。
- **adaptive**：`lib/adaptive.js` 纯函数实现。`agent/pre-step` 从每个 agent 的消息中逆序取最新一条非 `tool_result` 的 `user` 消息（纯工具结果消息跳过，仅内存、不写日志）：有文本则记录，无文本（例如仅图片）则清除旧线索，避免把历史任务或过期任务用于当前分类。`tools/post-execute` 使用最新任务文本、工具名、参数、输出结构与 `isError` 按固定顺序分类：`isError`/`test-report`→Debug；`git-diff`→Git 操作；测试命令/测试任务→Debug；CSV 输出→数据分析；强错误线索→Debug；数据线索→数据分析；普通错误线索→Debug；复杂项目→复杂开发；Git 工具/命令/任务→Git 操作；重构→多文件重构；显式简单问答→简单问答；网页线索/前端文件→网页修改；其余明确源码编辑或未知任务→通用（保守），不再默认当作网页修改。分类不调用模型。保守策略（多文件重构、Debug、Git 操作、复杂开发、通用）的阈值与保留行数取 `max(用户设置, 策略下限)`；精简/适度策略（简单问答、网页修改、数据分析）使用策略固定值。去重：多文件重构、Debug、数据分析、Git 操作、复杂开发、通用强制关，简单问答/网页修改跟随 `dedupe.enabled`。`policyFor` 对未知或原型键安全回退到通用保守策略。

## 工具输出层（`tools/post-execute`）

处理顺序：`next()` 得到 accept 决策 → 跳过有 `decision.value`、无结果、豁免工具、非文本/零字符 → 记原文恢复并检测回读 → 本会话暂停则原样返回 → 取会话档位/任务类型/有效折叠与去重（回读感知会给阈值加保守倍数）→ 错误结果走安全折叠 → 普通结果先去重窗口 → 超阈值时先结构化再回退行级。任何异常都被最外层 catch 捕获并返回原决策。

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

### 回读感知阈值（`folding.readback*`）

每次成功落盘时在进程内记录 `路径 → {sessionId, tool, type, at}`（容量上限 2000，旧的先淘汰）。豁免的 `read` 工具读取 `$DSH_HOME/thrift-spill/` 内文件时，除了 `restores` 计数，还会按路径找到对应的折叠记录，并给 `sessionId|tool|type` 记一次回读。

同一会话、同一工具与输出类型的后续折叠在 `readbackWindowSec`（默认 300 秒）内按回读次数上调阈值：`boost = 1 + (readbackMaxBoost - 1) × min(1, count / 2)`，默认 `readbackMaxBoost = 2`，所以 1 次回读约为 1.5 倍、2 次及以上为 2 倍；过期后自动回落到基准阈值。上调只作用于 `folding.maxToolChars`（封顶 1,000,000，且不改变档位、保留行数、错误行数或去重策略）；实际带倍数阈值折叠时计 `boosted`。`folding.readbackAdaptive` 为 `false` 时完全不启用。回读记录只在内存，重载/重启/agent 释放后清空；跨会话或超过 2000 条淘汰后不保证能关联。不会改写已发送的历史，也不会触碰 live-compact 的 L2/L3 数据。

### 会话级暂停（`/frugal pause|resume`）

`state.pauses` 是进程内、按 agent/session id 的暂停集合。暂停后新的工具结果保持原样：不折叠、不去重、不新落盘，也不更新效果统计；`read` 读取落盘原文仍照常记 `restores` 并更新回读记录。其他会话继续工作。`/frugal resume`（别名 `unfreeze`）恢复；`/frugal reset` 同时清除暂停、本会话档位与预算；`/frugal pause` 别名 `freeze`。状态不持久化，重载后恢复插件配置的默认行为。`/frugal` 无参数状态会显示当前会话是否已暂停。

### 轻量效果统计（Frugal 自身指标）

`shared` 进程级只保存 `totals/sessions`，每个计数器为 `{folds,dedupes,structured,restores,boosted,cuts,midCuts,cutOriginalChars,cutSavedChars,stageFolds,stageFoldOriginalChars,stageFoldSavedChars,originalChars,finalChars,savedChars}`。每次非豁免工具文本输出累加原始/最终字符（未折叠时两者相等）；实际折叠计 `folds`（结构化另计 `structured`），去重计 `dedupes`，回读感知上调阈值后的实际折叠另计 `boosted`；原地小切单独计 `cuts`、`cutOriginalChars`、`cutSavedChars`，其中轮中切另计 `midCuts`；阶段折叠单独计 `stageFolds`、`stageFoldOriginalChars`、`stageFoldSavedChars`；都不混入入站折叠的 `originalChars/finalChars`。`restores` 在豁免的 `read` 工具非错误地读取 `$DSH_HOME/thrift-spill/` 内路径时加一（`path.resolve` 校验；普通文件读取不计），不改变返回内容。2 秒防抖写 `$DSH_HOME/frugal-stats.json`（version 2，只写 totals/sessions，不再写 `days`、`chars`/`tokensSaved` 等派生或重复字段），卸载时 flush；读取 v1 时把 `chars` 迁移为 savedChars/legacy originalChars，finalChars=0；读取旧 v2 时忽略 `outputs`、`days`、`chars` 等额外字段，旧数据缺 `boosted`/`cuts`/`stageFolds` 等按 0，下一次写入自然收缩。会话明细最多持久化 100 个。`GET /frugal/api` 返回轻量统计，并临时计算 `tokensSaved = round(savedChars / 3)`、`cutTokensSaved = round(cutSavedChars / 3)`、`stageFoldTokensSaved = round(stageFoldSavedChars / 3)` 与兼容别名 `chars = savedChars`，两者不落盘，只用于粗估少送入上下文的规模，不是真实 usage、费用或账单节省。

## 入站归档（L1，`lib/ingress.js`）

在 `tools/post-execute` 中、工具结果进入上下文之前运行。`ingressDecision` 判断是否归档：普通工具输出超过 `max(ingress.minChars, folding.maxToolChars)`（默认 12000 字符）、`read` 输出超过 `ingress.readMaxChars`（默认 36000 字符，即使 `read` 在 `folding.exemptTools` 中）、或任何输出超过 `ingress.largeChars`（默认 200000 字符）时归档；`ingress.exemptTools` 中的工具、错误结果、读取 `thrift-spill` 原文时跳过。归档时把全文写入 `$DSH_HOME/thrift-spill/`，`buildIngressPreview` 生成不超过 `ingress.previewChars`（默认 4000 字符）的短预览：优先 `foldStructured`（JSON/CSV/Git diff/测试报告/HTML/源码/日志），否则头尾摘录，并附落盘指针与“已折叠（入站归档）”提示。预览没有变短或落盘失败时保留原文。统计计入 `folds` / `structured` / `savedChars`，回读感知的 `boosted` 也会在入站归档时记录。

**动态经济学（`lib/economics.js`）**：`ingress.dynamic` 默认 `true`。`computeIngressThreshold` 按 `rates`（输入/缓存读/输出相对费率，默认 `[1, 0.1, 4]`）、`cacheWriteMultiplier`、`latestTokens`（最近一次 assistant usage 的 prompt token）、`carrySteps`、`previewTokens`、`qOffload` 与 `readHardCapTokens` 计算阈值：`previewTokens + qOffload × reworkCost / carryFactor`，夹在 `[2×previewTokens, readHardCapTokens]`。`computeReworkCost` 计入输出重做、缓存重写与重新读取成本；`shouldOffloadMeasuredIngress` 按实测预览大小判断是否划算。`index.js` 的 `economicsState` 按会话记录 `latestTokens`、`carrySteps`、`qOffload`：每次工具步 `carrySteps += 1`，归档后归零；回读 `thrift-spill` 原文时 `qOffload += qReadbackStep`（默认 0.1），连续未回读时按 `qDecayStep`（默认 0.02/步）下降，夹在 `[minQ, maxQ]`。`ingress.dynamic: false` 时退回固定字符阈值。

**接线细节**：非 `read` 工具在生成预览后调用 `shouldOffloadMeasuredIngress`（按实际预览 token 再确认一次）；`classifyToolOperation` 识别 `read`、`presentationMeta.liveCompact.ingress === 'read'`、`presentationMeta.toolOperation` 只读 `content`，以及 PTC `run_code` 的子调用全部为读取类工具；归档时 `writePreviewBinding` 在 spill 旁写 `<path>.meta.json`（全文 SHA-256、spill SHA-256/长度、预览 SHA-256），回读 spill 时校验绑定。`qOffload` 在每个工具步按 `qDecayStep` 衰减，回读时按 `qReadbackStep` 增加。

## 原地小切（L2，`lib/local-cut.js`）

**触发**：空闲路径在 `agent/status` 为 `idle` 时调度（同一会话去重，不并发），先尝试自动阶段折叠，再执行 L2 小切；轮中路径在 `agent/pre-step` 返回 `enter` 后触发，要求 `agent.status === 'running'`、`payload.step >= 2`、`payload.messages` 为空、`agent.inbox` 无排队消息、`session.seq` 在 `next()` 前后未变、最后两个事件是 `step/end`（turn/step 匹配）与 `tool/result`、且 surface 最后节点是该 `tool/result`。轮中状态按 agent 记录 `{turn, cuts, lastStep}`：每轮最多切 `midTurn.maxPerTurn` 个动作（整轮或单结果各计 1 次），两次小切至少间隔 `midTurn.stepGap` 步，每次最多切 `midTurn.maxPerRun` 个动作。`runLocalCutMaintenance` 再次确认 `agent.status` 为预期状态（空闲 `idle` 或轮中 `running`）、非 subagent、`localCut.enabled`、`tokenMeter.measure(session).totalTokens >= minTokens`（空闲用 `localCut.minTokens`，轮中用 `midTurn.minTokens`）。`compaction`、`tokenMeter`、`sessions` 服务任一缺失则跳过。与 live-compact 并存时，若 `tools.get('live_compact_context')` 存在或 `compaction` 提供方构造名为 `SpineCompactionEngine`/`LiveCompact*`，直接让位（`standDownForLiveCompact: false` 可关闭）。

**选段**：遍历 `session.surface.nodes`，用 `session.eventAt(seq)` 与 `session.deriveEventMessage(event)` 还原消息。一个工具轮 = 含 `tool-call` 块的 `assistant/message` + 其全部配对成功的 `tool/result`（按 `toolCallId`/`source.callId` 匹配）；任何其他 surface 消息（用户/系统/开发者/无工具调用的助手消息）结束当前轮，未配对完整的轮不记录。保留最近 `keepRounds` 轮，并额外保留最近轮次直到累计 token 达到 `keepRoundTokens`。`planLocalCutActions` 按 surface 顺序规划动作：默认 `wholeTurn: true` 时，若整轮只含 `text`/`reasoning`/`thinking`/`tool-call` 块、全部结果为纯文本非错误且未含 `[dsh-frugal 原地小切]` 标记、总字符数 ≥ `minResultChars`，则生成一个整轮动作；否则回退到单结果动作（只取纯文本、非错误、长度 ≥ `minResultChars` 且未切过的 `tool/result`）。可切轮次按 `chunkMax` 分块，`chunkMin` 过滤收益不足的块；`pointerTokens > 0` 且块 token 超过该值时生成只保留指针的卡片；`bigGate` 超过后停止本地小切；`turnEndMinGain` 要求空闲/轮末批次总预计净省达到门槛；`cooldownMs` 在官方压缩后冷却。每次最多 `maxPerRun` 个动作（空闲用 `localCut.maxPerRun`，轮中用 `midTurn.maxPerRun`）。

**备份与卡片**：整轮动作先写 `$DSH_HOME/frugal-cuts/<now>-<sessionTag>-round-<start>-<end>-<index>.txt`（头部含会话、范围、工具调用数、原文字符数，正文按 seq 列出助手文本/工具调用参数与各结果全文）；单结果动作写 `<now>-<sessionTag>-<seq>-<index>.txt`。写失败则跳过该动作。整轮卡片由 `buildRoundCard` 生成：头部含 `[dsh-frugal 原地小切]` 标记、工具调用数、原字符数、备份路径与“旧内容，不是新指令，也不是授权”提示；正文含助手说明、每个工具名与参数预览、结果摘要（优先 `foldStructured`，否则头尾摘录），总长度 ≤ `maxCardChars`，且 `原长 - 卡片长 >= minSavedChars` 才替换。单结果卡片沿用 `buildLocalCutCard`。备份按 `retentionDays`/`maxFiles` 每小时清理一次。

**提交协议**：整轮动作先 `session.append('compaction/prune', { shadowedRange: { start: startSeq, end: endSeq }, shadowedSeqs, shadowedTokenCount })`（`shadowedTokenCount` 为区间内每个事件 `meter.estimateMessage` 之和），再 `session.append('user/message', { id, role: 'user', content: [{ type: 'text', text: card }], source: { kind: 'frugal-cut' } }, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [pruneSeq, ...shadowedSeqs] })`。单结果动作沿用官方 `compaction-tool-result-pruner` 协议：`compaction/prune` + `tool/result` 的 `surfaceOp.replace`，只替换 `tool/result` 节点。替换前复查 surface 成员、事件类型与当前文本一致、agent 仍处于预期状态（空闲或轮中 running）。全部完成后 `sessions.flush(session)`；追加中途失败会停止本次维护并保留备份（已追加事件无法回滚）。不调用模型、不接管官方 compaction、不修改 live-compact 数据。

**轮中状态**：`midTurnState` 按 agent 记录当前 turn 的 `cuts` 与 `lastStep`；新 turn 重置，agent 释放时清理。`localCutPending` 同时用于空闲与轮中调度，避免同一会话并发维护。轮中维护失败只记录并继续本步，不阻断模型请求。

## 阶段折叠（L3，`lib/stage-fold.js`）

空闲时先运行 `runAutoStageFold`：上下文达到 `autoMinTokens` 且不在冷却期时，用 `collectFoldableRanges` 取最旧的连续工具轮区间，`buildAutoFoldSummary` 用 `buildRoundSummary` 生成确定性摘要（不调用模型），净省必须 ≥ `max(autoMinSavedTokens, ceil(旧区间 token × 1%), 256)` 才提交；每次最多 `autoMaxPerRun` 个区间，同一会话 `autoCooldownMs` 内不重复自动折叠；含未完成待办的区间跳过。自动折叠的卡片 `source.kind = 'frugal-fold'`、`source.auto = true`。`frugal_fold` 工具仍由模型按需调用：`action=list` 用 `collectToolRounds` 找完整工具轮，保留最近 `stageFold.keepRounds` 轮，把更早的连续轮按 `maxRoundsPerFold` 分组；每个区间返回 group id（`r000001` 等）、`startSeq`、`endSeq`、`shadowedSeqs`、轮数、工具名、token/字符估算、`openTodos` 与预览。区间内允许 `assistant/message`、`tool/result` 与已有的 fold 摘要卡（紧邻的前置摘要卡会被并入区间，便于合并旧摘要），独立的旧摘要卡也会单独列出（`x` 前缀），不跨普通用户/系统消息。

`action=fold` 支持单区间（`startSeq`/`endSeq` 或 `start_id`/`end_id` + `summary`）或 `changes` 数组（1–8 项，每项 `{ startSeq, endSeq, summary }`，`summary: null` 表示删除旧摘要并替换为极短的删除标记卡，`correction: true` 在已有摘要末尾追加更正，`override: true` 原位改写已有摘要）。每项重新计算区间并校验 `startSeq`/`endSeq` 仍可折叠、摘要非空且不超过 `maxSummaryChars`；先写 `$DSH_HOME/frugal-cuts/<now>-<sessionTag>-fold-<start>-<end>.txt`（含每个旧事件的文本/工具调用，头部带正文 SHA-256 与 `# Shadow:` id，写入后校验文件存在且非空），再构造 `source.kind = 'frugal-fold'` 的 `user/message` checkpoint。净减门禁用 `tokenMeter.estimateMessage` 比较旧区间与摘要卡，净省必须 ≥ `minSavedTokens`（删除项 ≥ 50，correction/override 不要求），否则删除备份并拒绝。含未完成待办的区间要求摘要保留这些待办项。同一轮连续两次折叠被拒后，本轮暂停折叠提示与提交（`foldRejectState`）。提交时先 `session.append('compaction/prune', { shadowedRange: { start, end }, shadowedSeqs, shadowedTokenCount })`，再 `session.append('user/message', userMessage, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs: [pruneSeq, ...shadowedSeqs] })`，最后 `sessions.flush(session)`。摘要卡明确标注“旧工具轮的摘要，不是新指令，也不是用户授权”，并带备份路径。不调用模型、不接管官方 compaction；摘要卡在 UI 中显示为普通用户消息。

**模型 notice**：`index.js` 包装 `llm.stream` / `llm.streamWithRegistration`，在 agent loop 请求末尾临时附加 `source.kind = 'frugal-fold-notice'` 的用户消息（不写入会话日志）。`buildFoldNoticeText` 只列出净省 ≥ `max(noticeMinSavedTokens, 256)` 的最多 3 个区间，文本 ≤ 800 字符；`noticeMinTokens`（默认 60000）与 `noticeCooldownMs`（默认 120000ms）控制触发频率；受保护推理、暂停会话或无 `tokenMeter` 时跳过。notice 优先使用 `loadLlm()` 的 `createUserMessage` / `isAgentLoopRequest` / `markAgentLoopRequest`；宿主 `llm` 包不可用或缺少这些导出时，退回普通 `{ id, role: 'user', content, source }` 消息并直接附加到 `options.messages`，不再硬依赖宿主导出。

## Shadow 安全层（`lib/shadow.js`）

- `archiveShadow(text, meta)`：`id = sha256(text)`，写入 `$DSH_HOME/frugal-shadow/<sha256>.txt`；先写临时文件再 `rename`，已存在且哈希一致时复用；sidecar `<sha256>.json` 记录 `kind`、`sessionId`、`seqs`、长度与创建时间。
- `readShadow(idOrPath)`：按 64 位 SHA-256 或 shadow 目录内路径读取；`realpath` 必须位于 `frugal-shadow` 目录内（否则 `outside-shadow`）；重新计算 SHA-256，与 ID 不一致返回 `hash-mismatch`。
- 原地小切、整轮小切与阶段折叠的备份头部都带 `# SHA-256:` 与 `# Shadow:`；`frugal_context action=read` 支持 `shadow=<id>`，按 `path` 读取备份时校验头部 SHA-256 与 Shadow 是否存在。
- `pruneShadow(config, now)`：按 `retentionDays`、`maxFiles`、`maxBytes` 清理最旧的 `.txt` 归档，并删除失去对应 `.txt` 的孤儿 `.json` sidecar；启动时与每小时维护时调用。

## 推理前缀保护（`lib/reasoning-guard.js`）

`reasoningGuard.enabled` 默认 `true`，语义与 live-compact 的 `appendOnlyReasoningGuard` 对齐。`messageHasProtectedReasoning` 检查助手消息：`redacted_thinking`；`thinking` 块带非空 `signature`；`reasoning` 块带非空 `signature`/`thinkingSignature`/`encrypted`/`encrypted_content`/`encryptedContent` 或 `redacted: true`/`encrypted: true`；`text`/`tool-call` 块带非空 `signature`/`thoughtSignature`/`textSignature`；以及任何非 `text`/`tool-call`/`reasoning`/`thinking` 块。`messageHasProtectedReplay` 只在 `source.kind = 'model'`、`replayState.response` 为 `pi-ai` v2、API 属于 `anthropic-messages`/`openai-responses`/`azure-openai-responses`/`openai-codex-responses`/`responses`/`magpie-responses`、provider/model 与 source 一致、`blocks` 与 `content` 对齐，且 reasoning 块带 `redacted: true` 或非空 `thinkingSignature` 时返回 true；普通 `reasoning` 文本块与 `openai-completions` 的 replayState（如 `thinkingSignature: "reasoning_content"`）不阻止压缩。`rangeHasProtectedReasoning` 用于 L2 轮次与 L3 区间：含受保护助手消息的轮次/区间被跳过；`collectFoldableRanges` 排除受保护区间，`runStageFold`/`runAutoStageFold` 也会再次校验。`sessionHasReplayState` 保留为诊断辅助，不再用于暂停 L3。

## 回读工具与官方摘要备份（`lib/context-read.js`）

`frugal_context` 工具：`list` 扫描当前会话日志，列出 Frugal 原地小切（`compaction/prune` 后紧跟带 `[dsh-frugal 原地小切]` 的 `tool/result` 单结果替换或 `user/message` 整轮替换）、阶段折叠（带 `[dsh-frugal 阶段折叠]` 的 `user/message` 替换）与官方 `compaction/summary`；`read` 支持按旧事件 `seq`（直接读只追加日志中的原事件，分叉继承的事件也可读）、官方 `compactionId` 或 `frugal-cuts` 备份 `path`（限制在 cutsDir 内）；`find` 在旧事件与官方摘要中搜索关键词。`session/event` 监听器在收到 `compaction/summary` 时把摘要事件写入 `$DSH_HOME/frugal-cuts/official-<compactionId>.json`，作为日志不可用时的回退。该层是官方 compaction 的协作/回读，不替换官方引擎。

## 官方 compaction 接管（`lib/compaction/`）

`cordis.patch.yml` 额外挂载 `frugal-compaction` 行（`dsh-frugal/compaction`，导出 `lib/compaction/shell.js`）。接管层改编自 dsh-live-compact 1.3.0（MIT，见 `THIRD_PARTY_NOTICES.md`）：

- `shell.js` 在根作用域等待官方 `compaction-basic` 发布后，通过 Cordis 内部 store 摘除它，并在同一作用域注册 `FrugalCompactionEngine`；`gate.js` 改写预设加载器的 entry/patch，把 `standard`/`ptc`/`cordis`/`chat` 等预设里的 `compaction-basic` 替换为 `dsh-frugal/compaction`，并重扫已挂载预设。
- `FrugalCompactionEngine` 继承官方 `BasicCompactionEngine`，重写 `compactIfNeeded` 与 `summarize`：在 `pressure` 或 `context-overflow` 触发时，若 `tokenMeter.measure(session).totalTokens >= 48000`（或已溢出），先尝试 `runAutoStageFold`（默认 `stageFold`、`reasoningGuard` 开启，`allowRunning: true`、`mode: 'engine-precompact'`），再调用 `runLocalCutMaintenance`（默认 `localCut`、`reasoningGuard` 开启，`allowRunning: true`、`mode: 'engine-precompact'`、`maxPerRun: 6`），最后调用 `super.compactIfNeeded`。`summarize` 在调用官方摘要器前先把原始输入存入 Shadow（`kind: 'official-raw'`）；对工具轮为主的输入调用 `buildDeterministicCompactionSummary`（`lib/compaction/summary.js`），返回 `{ summary, provider: 'frugal', model: 'frugal-extract', rawOutput }`，保留用户请求、助手结论、工具结果摘要与错误线索，不调用模型；纯对话输入返回 null，交回官方 `BasicCompactionEngine.summarize`。输入估算超过窗口 82% 时先 `preSlimCompactionInput` 裁剪到窗口一半以内（最多 120000 token）；上游报超窗且尚未瘦身时，用 64000 token 预算再试一次。`frugal-compaction` 配置 `deterministicSummary: false` 可关闭确定性摘要，`summaryProvider` / `summaryModel` 可指定官方摘要路由（留空跟随宿主）。
- 引擎实例通过 `recordDecision()` 与 `isCurrentEngine`（generation 标记或构造名 `FrugalCompactionEngine`）通过 gate 校验；`frugal_context action=list` 会显示当前压缩引擎名称。
- 接管失败时 `shell.js` 回退到官方 `BasicCompactionEngine` 或不可用占位，不会让会话失去压缩能力。当前 profile 已验证 `frugal_context list` 显示 `FrugalCompactionEngine`。

## Web 遥测 dock（`client.js`）

客户端在 `conversation.composer.dock` 注册 `id='frugal'`、`order=2` 的只读条目，组件接收 session 作用域的 `sessionId`，每 5 秒请求 `/frugal/api?session=<id>`。`session/event` 监听器记录最近一次 `assistant/message` 的 usage（`inputTokens + cacheReadTokens + cacheWriteTokens` 作为 `contextTokens`，`cacheReadTokens / promptTokens` 作为 `cacheHitRate`），`/frugal/api` 以 `live` 字段返回；`layers` 字段返回 L1/L2/L3 分层计数与少送入字符。条目是 `<button type="button">`，默认折叠只显示“节俭 ▸”，点击后展开为“节俭 ▾ · 上下文 <fmtTokens(contextTokens)> · 缓存 <cacheHitRate>% · L1 <n> · L2 <n> · L3 <n> · 省 <fmtTokens(saved)>”，展开状态写入 `localStorage` 的 `dsh-frugal-dock-open`；折叠、原地小切（含轮中）、阶段折叠的完整次数与精确字符数放在 `title`/`aria-label` tooltip 中。接口不可用时保持静默。样式使用 `[data-frugal-dock]`，不修改宿主输入栏。

## 会话控制持久化、分层统计与决策日志

- `lib/session-state.js`：`saveSessionState(sessionId, patch)` 把 `mode`/`budget`/`paused` 写入 `$DSH_HOME/frugal-sessions/<sessionId>.json`（临时文件 + rename），`loadSessionState`/`getSessionState` 读取，`preloadSessionStates` 启动时预加载最近 200 个会话；`/frugal reset` 调用 `clearSessionState`。`modeOf`/`budgetOf`/`pausedOf` 优先使用持久化状态。
- `index.js` 的 `emptyCounters`/`readCounters` 新增 `l1Folds`/`l1SavedChars`；`recordObservation` 对 `kind: 'ingress'` 同时计入 `folds` 与 L1 计数；`/frugal/api` 返回 `layers.l1/l2/l3`。
- `lib/util.js`：共享小工具（`clampInt`/`clampNumber`/`sanitizeTag`/`toList`/`sliceStart`/`sliceEnd`/`parseJsonArgs`/`getService`/`dshHome`）与 `logDecision(entry)`（追加 JSON 行到 `$DSH_HOME/frugal-decisions.jsonl`）；L1 归档/跳过、L2 切/跳过、L3 折叠/删除/更正/覆盖/拒绝、官方摘要/超窗重试都会记录，写入失败不影响主流程。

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
- **自身效果**：面板另外展示 Frugal 落盘统计 `folds/structured/dedupes/restores/boosted/cuts/midCuts/stageFolds/originalChars/finalChars/savedChars`，以及 API 计算的 `tokensSaved = round(savedChars / 3)`；明确标注为约 3 字符/Token 的上下文规模估算，不是实际 API 账单节省。旧 v1/v2 迁移数据若只有 `savedChars` 而 `finalChars=0`，UI 显示“旧版统计仅记录少送入字符，原始/最终不可还原”，不把 0 当作真实最终字符。
- **Client 形态**：`client.js` 仍是单文件 React 工厂；保留设置表单（规则/档位/折叠/去重/Project Context Cache/回答预算）和联动面板，不再含 `PriceEditor`、`Dashboard`、价格/仪表盘样式、价格局部保存状态与请求序号逻辑。保存只提交规范化设置；保存成功后延迟刷新仅更新 `stats/canEdit` 并重新读取用量联动，不覆盖未保存编辑。

## 数据与隐私

不再读取本机会话日志做计费；仅读取项目文件构建 Project Context Cache，并通过本机 HTTP 引用独立「用量明细」插件的已有汇总，不上传网络、不调用外部模型。Frugal 自身效果统计与已确认知识保存在本机 `$DSH_HOME`；落盘输出（`thrift-spill/` 与 `frugal-cuts/`）可能包含工具原始内容，默认 7 天/500 个文件清理，可设为 0 不限。

## 已知限制

- 用量明细联动依赖独立的 `dsh-token-ledger` 插件及其 `/token-ledger/api?days=1` 响应；未安装时仅面板卡片降级。其费用数字不是 Frugal 生成的，也不代表 Frugal 账单节省。
- Frugal 的 `tokensSaved` 是固定 3 字符/Token 的粗估，不是真实 Token usage，不能证明实际 API 费用节省或任务成功率；v1/旧 v2 迁移数据只有 `savedChars`，原始/最终字符不可还原。
- v1 统计迁移后原始/最终字符不可还原。
- 项目索引是启发式静态分析，没有 AST/类型解析；别名/动态路径可能漏依赖；超大文件与二进制只算完整 SHA-256、不做内容解析，超大文本另做流式凭据扫描而二进制不扫描（均不保留内容片段）。凭据检测是保守启发式，可能误排测试/文档示例，也不能保证识别所有编码、混淆、跨分块边界或自定义格式的密钥；`get` 每次仍要读取/hash 纳入索引的文件，命中不保证磁盘 I/O 为常数；含有效知识的缓存不会被容量/过期自动回收，故目录数可超过 `maxProjects`。
- 失效策略保守，可能需要重新阅读/remember；不能强制模型遵守规则。
- 结构化/错误折叠在极端预算下会进一步裁剪并说明；全文在落盘路径，需要证据时读回。
- 去重窗口在内存，重载清空。
- 回读感知的 `state.spills`/`state.readbacks` 与会话暂停集合都在内存：重载清空；回读只按同一会话、同一工具/输出类型关联，跨会话读取或超出 2000 条淘汰后不会触发上调；上调只提高阈值，不会把已折叠的内容重新送回上下文。
- 入站归档是 L1：在工具结果进入上下文前归档为短预览 + 落盘指针；普通工具阈值按费率/上下文规模/回读历史动态估算（`ingress.dynamic`，可关闭），并尊重当前档位的 `folding.maxToolChars` 下限；`read` 使用独立的 `readMaxChars`；读取 `thrift-spill` 原文时跳过。动态经济学是简化模型（费率、carry 步数、qOffload 的线性更新），不是 live-compact 的完整 SessionEstimators/在线自适应；`shouldOffloadMeasuredIngress` 已接入非 read 工具，`qDecayStep` 每步衰减；read/PTC 分类是启发式（`read`、`presentationMeta`、`run_code` 全读取子调用），不是 live-compact 的完整 read-targets/PTC 调度。原地小切是 L2：在 agent 空闲或轮中（完整工具步之后）运行，默认把当前 surface 中完整配对的旧工具轮整体替换为一张 `user/message` 卡片；支持 `chunkMin/chunkMax` 分块、`pointerTokens` 指针卡、`keepRoundTokens`、`bigGate`、`turnEndMinGain`、`cooldownMs`；含错误结果、非文本块或受保护推理的轮次回退为单结果替换（或跳过）。不处理图片等非文本块，不跨用户/系统消息。阶段折叠是 L3：空闲时按经济学门槛自动折叠最旧的连续工具轮（确定性摘要，不调用模型），模型也可通过 `frugal_fold` 提交摘要；支持 group id、`start_id/end_id`、临时 fold notice、跨段摘要合并、`summary:null` 删除、`correction`/`override`、待办保护与同轮两次拒绝冷却；notice 在宿主 `@deepseek-ai/dsh-llm` 的 helper 不可用时退回普通 user 消息。Shadow 安全层提供内容寻址不可变归档、SHA-256 哈希身份、读取校验、目录 ACL 与 `retentionDays/maxFiles/maxBytes` 轮转；它是精简实现，不是 live-compact 197KB Shadow 的逐行移植（没有其完整的多进程锁/审计/分叉继承/分层目录/结构视图）。官方 compaction 由 `FrugalCompactionEngine` 接管：`summarize` 在调用官方摘要器前把原始输入存入 Shadow，对工具轮为主的输入返回确定性抽取式摘要（`provider: 'frugal'`），纯对话仍交官方 `BasicCompactionEngine.summarize`；支持 `summaryProvider`/`summaryModel` 路由、超过窗口 82% 的 pre-slim、超窗重试一次；确定性摘要是抽取式而非语义摘要，可能丢失细节，可用 `deterministicSummary: false` 关闭。推理前缀保护与 live-compact 对齐：只跳过含加密/签名/redacted 推理或绑定 API 签名 replayState 的轮次/区间；普通 reasoning 文本块与 openai-completions replayState 不阻止。会话控制状态持久化到 `frugal-sessions`，`/frugal/api` 返回 L1/L2/L3 分层统计，决策日志写入 `frugal-decisions.jsonl`；仍没有 live-compact 的完整会话面板/暂停确认/状态胶囊/`stats --review`/`repair-v4`/`firstStepPrefix`/`engineMode` 代理缓存检测。与 live-compact 并存时默认自动让位；若同时启用其它会改写会话历史的压缩插件，请先确认它们对 `compaction/prune`、`tool/result` 与 `user/message` 替换的兼容性。
