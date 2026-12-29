# dsh-frugal 配置参考

本文件是 `cordis.patch.yml` 的 `frugal` 行全部字段的完整参考（自 README 迁出）。README 只列常用项。

默认值来自插件 `Config` schema；布尔项默认 `true`。字段修改后重新启用插件或重启生效。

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
