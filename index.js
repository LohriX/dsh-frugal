/**
 * dsh-frugal — 节俭纪律
 *
 * 1. 在系统提示末尾注入可勾选的成本规则（新任务新会话、批量执行、短回答、
 *    缓存稳定、工具面瘦身、模型路由、谷时、大文件结论、会话卫生、复盘）。
 * 2. 在 tools/post-execute 折叠超长工具输出：按行保头尾、捞出错误行，
 *    全文落盘并给出路径；同一会话内的重复输出可去重为引用。
 * 3. 折叠/去重/原文恢复等自身效果指标累计写入 $DSH_HOME/frugal-stats.json，重启不清零。
 * 4. 结构化折叠（JSON/CSV/Git diff/测试报告/HTML/源码）与失败输出安全折叠。
 * 5. Project Context Cache：项目索引、文件指纹、依赖图、已确认知识及变更失效。
 * 6. 提供 /frugal 命令、/frugal/api、project_context 工具与设置页；完整 Token/API
 *    用量与费用统计由独立用量明细插件负责，本插件只提供轻量压缩效果统计与页面联动引用。
 */
import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, stat as statFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve as resolvePath, sep } from 'node:path'
import { readJsonBody, sendJson } from './lib/kit.js'
import { ProjectContextCache, resolveProjectConfig } from './lib/project-cache.js'
import { foldStructured, detectOutputType } from './lib/structured.js'
import { foldErrorText } from './lib/error-fold.js'
import { adaptiveDedupe, adaptiveFolding, classifyTaskType, taskTypeLabel } from './lib/adaptive.js'

export const name = 'frugal'
export const inject = ['systemPrompt', 'commands', 'webServer', 'tools']

const MODES = ['off', 'lean', 'task', 'strict', 'adaptive']
const LANGS = ['zh', 'en']

const RULES = [
  {
    id: 'session',
    zh: '新任务开新会话',
    en: 'Fresh session for a new task',
    descZh: '旧上下文只在相关时才有价值；继续做新事等于每一步都为历史付费。',
    descEn: 'Old context is only worth carrying when relevant; continuing new work pays for history every step.',
    zhLine: '新任务开新会话：旧上下文只在确实相关时才有价值；在同一会话里继续做新事，每一步都在为历史付费。',
    enLine: 'Start a new session for a new task: old context is only worth carrying when it is actually relevant; continuing new work in the same session pays for history at every step.',
  },
  {
    id: 'batch',
    zh: '能合并就合并',
    en: 'Batch what can be batched',
    descZh: '多步并成一次执行，跑完再汇报；不要逐条读终端、不要每个页面都截图。',
    descEn: 'Run several steps in one go, then report; do not read terminals line by line or screenshot every page.',
    zhLine: '能合并就合并：把多步并成一次执行，跑完再汇报；不要逐条读终端，也不要每个页面都截图。',
    enLine: 'Batch what can be batched: run several steps in one go, then report; do not read terminals line by line or screenshot every page.',
  },
  {
    id: 'output',
    zh: '回答短而有用',
    en: 'Short, useful answers',
    descZh: '先给结论、控制长度；但关键代码、diff 和报错要完整给出，不为了简短省略证据。',
    descEn: 'Lead with the conclusion and control length, but give key code, diffs, and errors completely rather than omitting evidence.',
    zhLine: '回答先给结论、控制长度；但关键代码、diff 和报错要完整给出，不要为了简短省略证据。',
    enLine: 'Lead with the conclusion and control length, but give key code, diffs, and errors completely instead of omitting evidence for brevity.',
  },
  {
    id: 'cache',
    zh: '保住前缀缓存',
    en: 'Protect the prefix cache',
    descZh: '别频繁换模型、预设、工具集；系统提示别放时间戳这类每轮都变的内容。',
    descEn: 'Avoid switching models, presets, or tool sets often; keep per-turn changing values out of the system prompt.',
    zhLine: '保住前缀缓存：不要频繁更换模型、agent 预设或工具集；系统提示里不要放时间戳等每轮都变的内容。',
    enLine: 'Protect the prefix cache: do not switch models, agent presets, or tool sets often, and keep per-turn changing values such as timestamps out of the system prompt.',
  },
  {
    id: 'schema',
    zh: '工具面瘦身',
    en: 'Keep the tool surface lean',
    descZh: '工具 schema 每轮都计费：MCP 按需启停，用不到的工具收起来。',
    descEn: 'Tool schemas are billed every turn: enable MCP servers on demand and put unused tools away.',
    zhLine: '工具 schema 也是成本：MCP 按需启停，用不到的工具收起来，不要为了“以后可能用”而常驻。',
    enLine: 'Tool schemas are a cost too: enable MCP servers on demand, put unused tools away, and do not keep tools resident for a hypothetical future need.',
  },
  {
    id: 'routing',
    zh: '按任务选模型',
    en: 'Pick the model per task',
    descZh: '常规用 flash、难任务才升 pro；子代理用便宜模型；思考档位按需调低。',
    descEn: 'Use flash for routine work, upgrade to pro only when needed, give subagents cheaper models, and lower thinking effort where possible.',
    zhLine: '按任务选模型：常规工作用 flash，确实困难才升 pro；子代理用便宜的模型；思考档位按任务调低。',
    enLine: 'Pick the model per task: use flash for routine work, upgrade to pro only when truly needed, give subagents cheaper models, and lower thinking effort where possible.',
  },
  {
    id: 'offpeak',
    zh: '谷时跑批量',
    en: 'Run batches off-peak',
    descZh: '不急的批量任务排到空闲时段，单价更低。',
    descEn: 'Schedule non-urgent batch work for off-peak hours, when rates are lower.',
    zhLine: '不急的批量任务排到谷时（空闲时段）再跑；需要现在答复的才立刻做。',
    enLine: 'Schedule non-urgent batch work for off-peak hours; only do immediately what the user needs now.',
  },
  {
    id: 'bigfile',
    zh: '大文件只给结论',
    en: 'Conclusions only for big files',
    descZh: '先脚本统计与抽取，只读结论；能用文本提取就别逐页截图。',
    descEn: 'Measure and extract with a script, read conclusions; prefer text extraction over page screenshots.',
    zhLine: '大文件只给结论：先用脚本做统计与抽取，只把结构、数量和关键行放进对话；能用文本提取就不要逐页截图或调视觉模型。',
    enLine: 'For large files report conclusions only: measure and extract with a script, and put structure, counts, and key lines in the conversation; prefer text extraction over page screenshots or a vision model.',
  },
  {
    id: 'hygiene',
    zh: '会话卫生',
    en: 'Session hygiene',
    descZh: '交付完就 /clear 或新开；长会话定期 /compact；旧会话归档。',
    descEn: 'After a delivery, /clear or start fresh; compact long sessions; archive old ones.',
    zhLine: '会话卫生：一个交付做完就 /clear 或新开；长会话定期 /compact；旧会话归档。',
    enLine: 'Session hygiene: after a delivery, /clear or start a new session; /compact long sessions periodically; archive old ones.',
  },
  {
    id: 'review',
    zh: '定期复盘',
    en: 'Review the bill',
    descZh: '用「用量明细」看最贵的几步，针对性调整比泛泛省更有效。',
    descEn: 'Use the usage page to find the most expensive steps; targeted fixes beat generic frugality.',
    zhLine: '定期复盘：用「用量明细」看最贵的几步，针对性调整（提示、工具、模型）比泛泛省更有效。',
    enLine: 'Review the bill: use the usage page to find the most expensive steps, and fix those specifically (prompt, tools, model) instead of saving generically.',
  },
  {
    id: 'project',
    zh: '项目上下文缓存',
    en: 'Project context cache',
    descZh: '首次先了解项目结构、核心文件与依赖并记录说明；之后只读与修改相关的文件，涉及公共组件再查依赖，改完运行测试并更新说明。',
    descEn: 'Map the project structure, core files, and dependencies first and record confirmed notes; afterward read only relevant files, query dependents for shared components, run tests, and refresh notes.',
    zhLine: '项目上下文缓存：首次接触项目时，先用 project_context 获取结构索引并阅读入口/核心文件，再用 project_context remember 保存已确认的结构与依赖说明；之后修改哪个功能就只读相关文件，涉及公共组件时用 project_context dependents 查依赖；修改完成后运行测试并更新项目说明。缓存只保存索引与已确认知识，不要相信过期代码。',
    enLine: 'Project context cache: on first contact, use project_context to obtain the structure index, read the entry/core files, then save confirmed structure and dependency notes with project_context remember; afterward read only files relevant to the feature, use project_context dependents when shared components are involved, run tests after changes, and refresh notes. The cache stores indexes and confirmed knowledge only; never trust stale code.',
  },
  {
    id: 'evidence',
    zh: '关键结论给证据',
    en: 'Evidence for key conclusions',
    descZh: '涉及代码、文件、日志的结论附上 路径:行号 或命令输出，别只给结论句。',
    descEn: 'Attach a path:line or the command output to conclusions about code, files, or logs; do not give the conclusion alone.',
    zhLine: '关键结论给证据：涉及代码、文件、日志的结论附上 路径:行号 或命令输出，不要只给结论句。',
    enLine: 'Attach evidence to key conclusions: for conclusions about code, files, or logs, cite path:line or the command output instead of giving the conclusion alone.',
  },
  {
    id: 'fresh',
    zh: '长任务优先新会话',
    en: 'Prefer a fresh session for long work',
    descZh: '完成一个交付或上下文明显变长时，建议 /clear 或新开；不要靠折叠硬撑。',
    descEn: 'After a delivery, or when context has grown long, suggest /clear or a new session instead of leaning on folding.',
    zhLine: '长任务优先新会话：完成一个交付、或上下文明显变长时，建议用户 /clear 或新开会话，不要靠折叠硬撑。',
    enLine: 'Prefer a fresh session for long work: after a delivery, or when the context has grown long, suggest /clear or a new session instead of leaning on folding.',
  },
]

const RULE_IDS = RULES.map((rule) => rule.id)
const OFF_BY_DEFAULT = new Set(['evidence', 'fresh'])

const DEFAULT_CONFIG = {
  mode: 'lean',
  language: 'zh',
  answerBudgetChars: 0,
  rules: Object.fromEntries(RULE_IDS.map((id) => [id, !OFF_BY_DEFAULT.has(id)])),
  folding: {
    enabled: true,
    structured: true,
    maxToolChars: 12000,
    headLines: 40,
    tailLines: 16,
    maxErrorLines: 30,
    exemptTools: ['read', 'todo_write', 'update_goal', 'ask_user_question'],
  },
  dedupe: {
    enabled: false,
    windowSec: 90,
  },
  spill: {
    retentionDays: 7,
    maxFiles: 500,
  },
  project: resolveProjectConfig({}),
}

const ERROR_RE = /\b(?:error|errors|err|failed|failure|fatal|panic|exception|denied|refused|timeout|timed out|warn|warning)\b|失败|错误|异常|超时|拒绝|中断|报错/i

function toList(value, fallback) {
  if (Array.isArray(value)) {
    const list = value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    return list.length > 0 ? list : fallback
  }
  if (typeof value === 'string' && value.trim()) {
    return value.split(',').map((item) => item.trim()).filter(Boolean)
  }
  return fallback
}

function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.floor(number)))
}

function resolveConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const mode = MODES.includes(input.mode) ? input.mode : DEFAULT_CONFIG.mode
  const language = LANGS.includes(input.language) ? input.language : DEFAULT_CONFIG.language
  const budget = clampInt(input.answerBudgetChars, 0, 100000, DEFAULT_CONFIG.answerBudgetChars)

  const rules = {}
  const givenRules = input.rules && typeof input.rules === 'object' ? input.rules : {}
  for (const id of RULE_IDS) {
    rules[id] = typeof givenRules[id] === 'boolean' ? givenRules[id] : DEFAULT_CONFIG.rules[id]
  }

  const foldingInput = input.folding && typeof input.folding === 'object' ? input.folding : {}
  const folding = {
    enabled: foldingInput.enabled !== false,
    structured: foldingInput.structured !== false,
    maxToolChars: clampInt(foldingInput.maxToolChars, 0, 1000000, DEFAULT_CONFIG.folding.maxToolChars),
    headLines: clampInt(foldingInput.headLines, 4, 200, DEFAULT_CONFIG.folding.headLines),
    tailLines: clampInt(foldingInput.tailLines, 0, 100, DEFAULT_CONFIG.folding.tailLines),
    maxErrorLines: clampInt(foldingInput.maxErrorLines, 0, 100, DEFAULT_CONFIG.folding.maxErrorLines),
    exemptTools: toList(foldingInput.exemptTools, DEFAULT_CONFIG.folding.exemptTools),
  }
  if (folding.enabled && folding.maxToolChars <= 0) folding.maxToolChars = DEFAULT_CONFIG.folding.maxToolChars

  const dedupeInput = input.dedupe && typeof input.dedupe === 'object' ? input.dedupe : {}
  const dedupe = {
    enabled: typeof dedupeInput.enabled === 'boolean' ? dedupeInput.enabled : DEFAULT_CONFIG.dedupe.enabled,
    windowSec: clampInt(dedupeInput.windowSec, 0, 3600, DEFAULT_CONFIG.dedupe.windowSec),
  }

  const spillInput = input.spill && typeof input.spill === 'object' ? input.spill : {}
  const spill = {
    retentionDays: clampInt(spillInput.retentionDays, 0, 3650, DEFAULT_CONFIG.spill.retentionDays),
    maxFiles: clampInt(spillInput.maxFiles, 0, 100000, DEFAULT_CONFIG.spill.maxFiles),
  }

  const project = resolveProjectConfig(input.project)

  return { mode, language, answerBudgetChars: budget, rules, folding, dedupe, spill, project }
}

function plainConfig(config) {
  return {
    mode: config.mode,
    language: config.language,
    answerBudgetChars: config.answerBudgetChars,
    rules: { ...config.rules },
    folding: { ...config.folding, exemptTools: [...config.folding.exemptTools] },
    dedupe: { ...config.dedupe },
    spill: { ...config.spill },
    project: { ...config.project, ignoreDirs: [...config.project.ignoreDirs] },
  }
}

const ZH_STRICT_EXTRA = [
  '- 每轮只做必要动作：能复用已有结论就不重跑，能少一次工具调用就少一次。',
  '- 不复述文件内容，不粘贴长 diff，不重复解释已经说过的内容。',
  '- 汇报格式固定：结论 → 证据（路径或行号）→ 下一步，尽量不超过 5 行。',
].join('\n')

const EN_STRICT_EXTRA = [
  '- Do only what the turn needs: reuse existing conclusions instead of rerunning, and skip a tool call when it is not necessary.',
  '- Do not quote file contents, do not paste long diffs, and do not repeat explanations already given.',
  '- Report as: conclusion -> evidence (path or line) -> next step, in at most about 5 lines.',
].join('\n')

const TASK_EXTRA_ZH = [
  '- 本轮以任务完成度和准确度优先，省 token 排在后面：需要完整证据、完整 diff、完整步骤时就给出来，不要为了简短省略。',
  '- 不确定时先验证（读文件、跑命令、查文档）再下结论；宁可多一步验证，不要猜。',
  '- 汇报包含：改了什么、证据在哪（路径:行号或命令输出）、验证结果。',
].join('\n')

const TASK_EXTRA_EN = [
  '- This turn prioritizes completing the task correctly; saving tokens comes after. When full evidence, full diffs, or full steps are needed, provide them instead of omitting details for brevity.',
  '- When unsure, verify first (read the file, run the command, check the docs) and conclude after; prefer one more verification step over guessing.',
  '- Report what changed, where the evidence is (path:line or command output), and how it was verified.',
].join('\n')

const ADAPTIVE_EXTRA_ZH = [
  '- 当前是 adaptive（自适应）档位：插件按任务类型确定性调整折叠阈值与去重策略，不额外调用模型判断。',
  '- 无论档位多严格，都不要为了省 token 删掉完成当前任务真正需要的错误证据或代码证据。',
].join('\n')

const ADAPTIVE_EXTRA_EN = [
  '- The adaptive mode adjusts folding thresholds and dedupe rules deterministically from the task type without an extra model call.',
  '- Regardless of how strict the mode is, never drop error evidence or code evidence needed to complete the current task.',
].join('\n')

// Task mode is a guarantee, not a suggestion: it lifts the fold floor, keeps
// more lines, and turns dedupe off so accuracy never depends on looking back.
const TASK_FLOOR = { maxToolChars: 20000, headLines: 80, tailLines: 30, maxErrorLines: 40 }

function effectiveFolding(config, mode, taskType = 'general') {
  const folding = { ...config.folding, exemptTools: config.folding.exemptTools }
  if (mode === 'task' && folding.enabled) {
    folding.maxToolChars = Math.max(folding.maxToolChars, TASK_FLOOR.maxToolChars)
    folding.headLines = Math.max(folding.headLines, TASK_FLOOR.headLines)
    folding.tailLines = Math.max(folding.tailLines, TASK_FLOOR.tailLines)
    folding.maxErrorLines = Math.max(folding.maxErrorLines, TASK_FLOOR.maxErrorLines)
  }
  if (mode === 'adaptive') return adaptiveFolding(config, taskType)
  return folding
}

function effectiveDedupe(config, mode, taskType = 'general') {
  if (mode === 'task') return { enabled: false, windowSec: config.dedupe.windowSec }
  if (mode === 'adaptive') return adaptiveDedupe(config, taskType)
  return config.dedupe
}

function foldLine(language) {
  return language === 'zh'
    ? '- 工具输出被折叠时，先看摘要与落盘路径；确需细节再按行读取，不要整篇复述。'
    : '- When a tool result was folded, read the summary and the spill path first; open the full text by lines only when details matter.'
}

function budgetLine(language, budget) {
  if (!budget || budget <= 0) return ''
  return language === 'zh'
    ? `- 本轮回答控制在 ${budget} 字以内。`
    : `- Keep this reply within ${budget} characters.`
}

function sectionText(config) {
  if (config.mode === 'off') return ''
  const zh = config.language === 'zh'
  const task = config.mode === 'task'
  const adaptive = config.mode === 'adaptive'
  const lines = RULES
    .filter((rule) => config.rules[rule.id] && !(task && rule.id === 'output'))
    .map((rule) => `- ${zh ? rule.zhLine : rule.enLine}`)
  const header = task
    ? (zh ? '## 任务模式：完成度与准确度优先（dsh-frugal）' : '## Task mode: completion and accuracy first (dsh-frugal)')
    : adaptive
      ? (zh ? '## 自适应成本纪律（dsh-frugal）' : '## Adaptive cost discipline (dsh-frugal)')
      : (zh ? '## 成本纪律（dsh-frugal）' : '## Cost discipline (dsh-frugal)')
  return [
    header,
    ...lines,
    task ? (zh ? TASK_EXTRA_ZH : TASK_EXTRA_EN) : '',
    adaptive ? (zh ? ADAPTIVE_EXTRA_ZH : ADAPTIVE_EXTRA_EN) : '',
    config.folding.enabled ? foldLine(config.language) : '',
    config.mode === 'strict' ? (zh ? ZH_STRICT_EXTRA : EN_STRICT_EXTRA) : '',
    task ? '' : budgetLine(config.language, config.answerBudgetChars),
  ].filter(Boolean).join('\n')
}

function measureText(blocks) {
  let total = 0
  for (const block of blocks ?? []) {
    if (block && block.type === 'text' && typeof block.text === 'string') total += block.text.length
  }
  return total
}

function clipLine(line, max) {
  if (line.length <= max) return line
  return `${line.slice(0, Math.max(0, max - 1))}…`
}

function foldText(text, folding, markerFor, threshold = folding.maxToolChars) {
  if (text.length <= threshold) return null
  const lines = text.split('\n')
  const headN = Math.min(folding.headLines, lines.length)
  const tailN = Math.min(folding.tailLines, Math.max(0, lines.length - headN))
  const middleEnd = lines.length - tailN
  const middle = lines.slice(headN, middleEnd)

  // One huge line (minified JSON, base64): fall back to character clipping.
  if (middle.length === 0) {
    const reserve = 220
    const available = Math.max(1, folding.maxToolChars - reserve)
    const headChars = Math.floor(available * 0.66)
    const tailChars = Math.max(0, available - headChars)
    let headText = text.slice(0, headChars)
    let tailText = tailChars > 0 ? text.slice(text.length - tailChars) : ''
    if (/[\uD800-\uDBFF]$/.test(headText)) headText = headText.slice(0, -1)
    if (/^[\uDC00-\uDFFF]/.test(tailText)) tailText = tailText.slice(1)
    const removed = text.length - headText.length - tailText.length
    if (removed <= 0) return null
    return { text: `${headText}${markerFor({ removed, omitted: 0, errors: 0 })}${tailText}`, removed }
  }

  const slots = Math.max(8, folding.headLines + folding.tailLines + folding.maxErrorLines + 2)
  const perLine = Math.max(60, Math.floor(folding.maxToolChars / slots))
  const head = lines.slice(0, headN).map((line) => clipLine(line, perLine))
  const tail = tailN > 0 ? lines.slice(middleEnd).map((line) => clipLine(line, perLine)) : []
  const errors = []
  for (const line of middle) {
    if (errors.length >= folding.maxErrorLines) break
    if (ERROR_RE.test(line)) errors.push(clipLine(line, perLine))
  }

  const errorBlock = errors.length > 0
    ? `\n[... 中间保留 ${errors.length} 条错误行 ...]\n${errors.join('\n')}\n`
    : ''
  const headText = head.join('\n')
  const tailText = tail.join('\n')
  const kept = headText.length + errorBlock.length + tailText.length
  const removed = text.length - kept
  if (removed <= 0) return null
  return {
    text: `${headText}${errorBlock}${markerFor({ removed, omitted: middle.length - errors.length, errors: errors.length })}${tailText}`,
    removed,
  }
}

function foldContent(blocks, folding, markerFor) {
  let next = blocks
  for (let guard = 0; guard < 8; guard += 1) {
    const total = measureText(next)
    if (total <= folding.maxToolChars) break
    let target = -1
    let largest = 0
    for (let index = 0; index < next.length; index += 1) {
      const block = next[index]
      if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > largest) {
        largest = block.text.length
        target = index
      }
    }
    if (target < 0) break
    const others = total - largest
    const threshold = Math.max(200, Math.min(folding.maxToolChars, folding.maxToolChars - others))
    const folded = foldText(next[target].text, folding, markerFor, threshold)
    if (!folded) break
    next = next.slice()
    next[target] = { ...next[target], text: folded.text }
  }
  return next
}

function replaceTextBlocks(blocks, text) {
  const next = []
  let placed = false
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') {
      if (!placed) {
        next.push({ ...block, text })
        placed = true
      }
      continue
    }
    next.push(block)
  }
  return placed ? next : blocks
}

function hashText(text) {
  return createHash('sha1').update(text).digest('hex')
}

function sanitizeId(value) {
  return String(value ?? 'call').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48)
}

function parseArgs(raw) {
  let input = String(raw ?? '').trim()
  if (input.toLowerCase().startsWith('frugal')) input = input.slice(6).trim()
  return input
}

function modeLabel(mode, language) {
  if (language !== 'zh') {
    return mode === 'off' ? 'off' : mode === 'task' ? 'task' : mode === 'strict' ? 'strict' : mode === 'adaptive' ? 'adaptive' : 'lean'
  }
  return mode === 'off' ? '关闭' : mode === 'task' ? '任务' : mode === 'strict' ? '严格' : mode === 'adaptive' ? '自适应' : '精简'
}

// 路由与请求体工具来自共享 kit（lib/kit.js 由 dsh-plugin-kit/sync.mjs 生成）。

// Fold/dedupe accounting is process-wide: a plugin reload must not reset or
// clobber it while several instances overlap.
// 3 字符/Token 仅用于描述少送入上下文的规模，不是真实 usage，也不产生费用结论。
const CHARS_PER_TOKEN_ESTIMATE = 3

function emptyCounters() {
  return { folds: 0, dedupes: 0, structured: 0, restores: 0, originalChars: 0, finalChars: 0, savedChars: 0 }
}

function addCounters(target, source) {
  for (const key of Object.keys(target)) target[key] += Math.max(0, Number(source[key]) || 0)
  return target
}

function readCounters(raw) {
  const value = raw && typeof raw === 'object' ? raw : {}
  const count = (key) => Math.max(0, Math.floor(Number(value[key]) || 0))
  const savedChars = Math.max(0, Math.floor(Number(value.savedChars ?? value.chars) || 0))
  // v1 only stored saved chars (`chars`); treat that as the legacy original
  // so old totals still render, while new observations carry both figures.
  const originalChars = value.originalChars == null ? savedChars : count('originalChars')
  const finalChars = value.finalChars == null ? 0 : count('finalChars')
  return {
    folds: count('folds'),
    dedupes: count('dedupes'),
    structured: count('structured'),
    restores: count('restores'),
    originalChars,
    finalChars,
    savedChars,
  }
}

function estimateTokensSaved(savedChars) {
  return Math.round(Math.max(0, Math.floor(Number(savedChars) || 0)) / CHARS_PER_TOKEN_ESTIMATE)
}

function publicCounters(counters) {
  // `chars` 保留为 v1 以来累计节省字符的 API 兼容别名；`tokensSaved` 为固定比例估算。
  return { ...counters, chars: counters.savedChars, tokensSaved: estimateTokensSaved(counters.savedChars) }
}

const shared = {
  loadPromise: null,
  file: '',
  totals: emptyCounters(),
  sessions: new Map(),
  dirty: false,
  timer: null,
}

function statsSnapshot() {
  return {
    version: 2,
    updatedAt: new Date().toISOString(),
    totals: { ...shared.totals },
    sessions: [...shared.sessions.entries()]
      .map(([id, stat]) => [id, { ...stat }])
      .sort((a, b) => b[1].savedChars - a[1].savedChars)
      .slice(0, 100),
  }
}

async function flushStats() {
  if (!shared.dirty || !shared.file) return
  shared.dirty = false
  try {
    await mkdir(dirname(shared.file), { recursive: true })
    await writeFile(shared.file, JSON.stringify(statsSnapshot()), 'utf8')
  } catch {
    /* stats are best-effort */
  }
}

function scheduleStats() {
  shared.dirty = true
  if (shared.timer) return
  shared.timer = setTimeout(() => {
    shared.timer = null
    void flushStats()
  }, 2000)
  shared.timer.unref?.()
}

async function loadStatsNow() {
  try {
    const data = JSON.parse(await readFile(shared.file, 'utf8'))
    if (!data || (data.version !== 1 && data.version !== 2)) return
    addCounters(shared.totals, readCounters(data.totals))
    if (Array.isArray(data.sessions)) {
      for (const item of data.sessions) {
        if (!Array.isArray(item) || item.length < 2) continue
        const [id, stat] = item
        if (typeof id !== 'string' || !stat) continue
        const current = shared.sessions.get(id) ?? emptyCounters()
        addCounters(current, readCounters(stat))
        shared.sessions.set(id, current)
      }
    }
    // v2 旧文件中的 outputs/days 与 v1 旧文件只用于读取兼容；新写入只保留轻量效果统计。
  } catch {
    /* 首次运行、损坏或不可读的旧统计文件按空统计继续，绝不影响工具输出处理。 */
  }
}

function loadStats() {
  if (shared.loadPromise || !shared.file) return shared.loadPromise
  shared.loadPromise = loadStatsNow()
  return shared.loadPromise
}

function applyCounterDelta(sessionId, delta) {
  addCounters(shared.totals, delta)
  const session = shared.sessions.get(sessionId) ?? emptyCounters()
  addCounters(session, delta)
  shared.sessions.set(sessionId, session)
  scheduleStats()
}

function recordObservation(sessionId, { kind = null, structured = false, originalChars = 0, finalChars = 0 } = {}) {
  const original = Math.max(0, Math.floor(Number(originalChars) || 0))
  if (original <= 0) return
  const final = Math.max(0, Math.min(original, Math.floor(Number(finalChars) || 0)))
  const delta = emptyCounters()
  delta.originalChars = original
  delta.finalChars = final
  delta.savedChars = original - final
  if (kind === 'fold') delta.folds = 1
  else if (kind === 'dedupe') delta.dedupes = 1
  if (kind === 'fold' && structured) delta.structured = 1
  applyCounterDelta(sessionId, delta)
}

function recordRestore(sessionId) {
  const delta = emptyCounters()
  delta.restores = 1
  applyCounterDelta(sessionId, delta)
}

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function spillDir() {
  return join(dshHome(), 'thrift-spill')
}

function spillPathFromToolArgs(raw) {
  let args = raw
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch {
      return ''
    }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return ''
  for (const key of ['path', 'file_path', 'filePath', 'file', 'filename']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim()
  }
  return ''
}

function isSpillPath(path) {
  if (!path) return false
  const dir = resolvePath(spillDir())
  const full = resolvePath(path)
  return full === dir || full.startsWith(dir.endsWith(sep) ? dir : dir + sep)
}

let lastSpillPrune = 0

/**
 * Delete folded-text files older than `retentionDays` and keep at most
 * `maxFiles` newest. `0` disables either rule. Best-effort: any filesystem
 * error is ignored so cleanup can never break a tool result.
 */
export async function pruneSpills(dir, options = {}, now = Date.now()) {
  const retentionDays = Number.isFinite(options.retentionDays) ? options.retentionDays : 7
  const maxFiles = Number.isFinite(options.maxFiles) ? options.maxFiles : 500
  let names
  try {
    names = await readdir(dir)
  } catch {
    return { removed: 0, total: 0 }
  }
  const files = []
  for (const name of names) {
    const full = join(dir, name)
    try {
      const info = await statFile(full)
      if (info.isFile()) files.push({ full, mtime: info.mtimeMs })
    } catch {
      /* vanished or unreadable: skip */
    }
  }
  files.sort((a, b) => b.mtime - a.mtime)
  const cutoff = retentionDays > 0 ? now - retentionDays * 86400000 : 0
  const keep = []
  let removed = 0
  for (const file of files) {
    if (cutoff > 0 && file.mtime < cutoff) {
      try {
        await unlink(file.full)
        removed += 1
      } catch {
        /* ignore */
      }
      continue
    }
    keep.push(file)
  }
  if (maxFiles > 0 && keep.length > maxFiles) {
    for (const file of keep.slice(maxFiles)) {
      try {
        await unlink(file.full)
        removed += 1
      } catch {
        /* ignore */
      }
    }
  }
  return { removed, total: files.length }
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const state = {
    modes: new Map(),
    budgets: new Map(),
    seen: new Map(),
    tasks: new Map(),
  }
  const projectCache = new ProjectContextCache({ dshHome: dshHome(), config: config.project })

  shared.file = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'frugal-stats.json')
  loadStats()

  // Folded originals are a cache, not history: prune stale files on load and
  // at most once an hour while the plugin keeps writing new ones.
  lastSpillPrune = Date.now()
  void pruneSpills(spillDir(), config.spill).catch(() => {})

  ctx.effect(() => () => {
    if (shared.timer) {
      clearTimeout(shared.timer)
      shared.timer = null
    }
    if (shared.dirty) void flushStats()
  }, 'frugal: flush fold stats')

  const configEditor = ctx.get('configEditor')
  const entry = ctx.fiber?.entry

  const modeOf = (sessionId) => (sessionId && state.modes.has(sessionId) ? state.modes.get(sessionId) : config.mode)
  const budgetOf = (sessionId) => (sessionId && state.budgets.has(sessionId) ? state.budgets.get(sessionId) : config.answerBudgetChars)

  const bucketFor = (sessionId) => {
    let bucket = state.seen.get(sessionId)
    if (!bucket) {
      bucket = new Map()
      state.seen.set(sessionId, bucket)
    }
    return bucket
  }

  ctx.effect(() => ctx.systemPrompt.section({
    name: 'frugal',
    order: 1000,
    text: (context) => {
      const sessionId = context.session?.id
      return sectionText({ ...config, mode: modeOf(sessionId), answerBudgetChars: budgetOf(sessionId) })
    },
  }), 'frugal: cost discipline section')

  ctx.on('agent/disposed', ({ agent }) => {
    state.modes.delete(agent.id)
    state.budgets.delete(agent.id)
    state.seen.delete(agent.id)
    state.tasks.delete(agent.id)
  })

  // Track the latest user request per agent for deterministic adaptive
  // classification. A pre-step payload may contain a message batch or the
  // whole history, so take only the newest non-tool-result user message;
  // textless user turns clear stale hints instead of reusing an older task.
  // No extra model call is made and nothing is added to the system prompt
  // from this per-turn state (keeping the prefix cache stable).
  ctx.on('agent/pre-step', async (payload, next) => {
    try {
      const id = payload?.agent?.id
      const messages = Array.isArray(payload?.messages) ? payload.messages : []
      for (let index = messages.length - 1; index >= 0; index -= 1) {
        const message = messages[index]
        if (!message || message.role !== 'user') continue
        // Tool results may also arrive as user-role messages; they are not a
        // new task and must not overwrite or clear the latest request.
        if (Array.isArray(message.content) && message.content.some((block) => block && block.type === 'tool_result')) continue
        const text = (Array.isArray(message.content)
          ? message.content
              .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
              .map((block) => block.text)
              .join('\n')
          : (typeof message.content === 'string' ? message.content : '')).trim()
        if (id) {
          // A user turn with no text (for example an image-only message) makes
          // the task type unknown; clear stale hints so classification falls
          // back to the conservative general policy.
          if (text) state.tasks.set(id, text.slice(0, 16000))
          else state.tasks.delete(id)
        }
        break
      }
    } catch {
      /* task hints are best-effort and never block a step */
    }
    return next()
  })

  const describeChanged = (changed) => {
    if (!changed) return ''
    const parts = []
    if (changed.added?.length) parts.push(`新增 ${changed.added.slice(0, 6).join('、')}${changed.added.length > 6 ? ` 等 ${changed.added.length} 个` : ''}`)
    if (changed.modified?.length) parts.push(`修改 ${changed.modified.slice(0, 6).join('、')}${changed.modified.length > 6 ? ` 等 ${changed.modified.length} 个` : ''}`)
    if (changed.removed?.length) parts.push(`删除 ${changed.removed.slice(0, 6).join('、')}${changed.removed.length > 6 ? ` 等 ${changed.removed.length} 个` : ''}`)
    return parts.join('；')
  }

  const formatProjectResult = (result, action = 'get') => {
    const lines = [
      `项目上下文缓存：${result.root}`,
      `索引 ${result.stats.files} 个文件、${result.stats.edges} 条依赖、${result.stats.components} 个组件；已确认知识 ${result.stats.activeNotes} 条，失效 ${result.stats.staleNotes} 条${result.truncated ? '；文件数达到上限，索引已截断' : ''}${result.stats.skippedSensitive > 0 ? `；已排除 ${result.stats.skippedSensitive} 个敏感或不可缓存条目（不返回路径/内容）` : ''}。`,
    ]
    if (result.warning) lines.push(result.warning)
    const changeCount = (result.changed?.counts?.modified || 0) + (result.changed?.counts?.added || 0) + (result.changed?.counts?.removed || 0)
    if (result.firstVisit) {
      lines.push('首次索引：先阅读下面的入口/核心文件，确认后再用 action=remember 保存项目结构、组件关系和依赖说明。')
    } else if (action === 'refresh' && changeCount === 0 && !(result.invalidated?.length)) {
      lines.push('已强制刷新索引；文件内容与缓存一致，没有摘要被失效。')
    } else if (result.refreshed) {
      lines.push('索引已按磁盘文件 hash 刷新；旧摘要随变更自动失效，不要继续依赖失效摘要。')
    }
    const changedText = describeChanged(result.changed)
    if (changedText) lines.push(`本次文件变化：${changedText}。`)
    if (result.invalidated?.length) {
      lines.push(`已失效 ${result.invalidated.length} 条旧摘要：${result.invalidated.slice(0, 5).map((note) => note.text.slice(0, 80)).join('；')}${result.invalidated.length > 5 ? ' …' : ''}`)
    }
    lines.push('', result.outline || '（没有可展示的结构摘要）')
    if (result.entryPoints?.length) lines.push('', `入口候选：${result.entryPoints.join('、')}`)
    if (result.keyFiles?.length) lines.push(`优先阅读/核对的核心文件：${result.keyFiles.join('、')}`)
    if (result.notes?.length) {
      lines.push('', `已确认且仍然有效的项目知识（${result.notes.length} 条）：`)
      for (const note of result.notes.slice(0, 20)) {
        lines.push(`- [${note.id}] ${note.text}${note.files?.length ? `（关联：${note.files.join('、')}）` : '（项目级）'}`)
      }
    }
    lines.push('', '之后修改哪个功能就只读相关文件；涉及公共组件先用 action=dependents 查谁依赖它；修改完成后运行测试，并用 action=remember 更新已确认的项目说明。')
    return {
      message: lines.join('\n'),
      root: result.root,
      projectId: result.projectId,
      firstVisit: result.firstVisit,
      refreshed: result.refreshed,
      changed: result.changed,
      invalidated: result.invalidated,
      outline: result.outline,
      entryPoints: result.entryPoints,
      keyFiles: result.keyFiles,
      components: result.components,
      externalDependencies: result.externalDependencies,
      packageInfo: result.packageInfo,
      notes: result.notes,
      staleNotes: result.staleNotes,
      stats: result.stats,
      truncated: result.truncated,
      cachePersisted: result.cachePersisted,
      ...(result.warning ? { warning: result.warning } : {}),
    }
  }

  ctx.effect(() => ctx.tools.register({
    name: 'project_context',
    description: '项目上下文缓存：首次获取项目结构索引、核心文件与依赖说明；之后按变更 hash 自动失效旧摘要、查询组件依赖、保存已确认的项目知识。action=get 读取/自动刷新索引；dependents 查某文件被哪些文件直接/间接依赖；remember 保存已确认的项目说明（可关联文件）；forget 删除摘要；refresh 强制重建索引。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['get', 'refresh', 'dependents', 'remember', 'forget'], description: '操作' },
        project: { type: 'string', description: '项目根目录；省略时使用当前工作目录/工作区' },
        files: { type: 'array', items: { type: 'string' }, description: 'dependents 或 remember 关联的相对/绝对文件路径' },
        text: { type: 'string', description: 'remember 保存的已确认项目知识，最多 4000 字符' },
        id: { type: 'string', description: 'forget 要删除的摘要 id（可前缀匹配）' },
      },
      required: ['action'],
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
    },
    async execute(args, exec) {
      if (!config.project.enabled) return { message: '项目上下文缓存已在「节俭纪律」设置中关闭；需要时请先启用。' }
      const action = String(args?.action || 'get')
      const baseCwd = (() => {
        for (const candidate of [exec?.host?.cwd, exec?.agent?.session?.header?.cwd, exec?.agent?.cwd, process.cwd()]) {
          if (typeof candidate === 'string' && candidate.trim()) return candidate
        }
        return process.cwd()
      })()
      const requested = typeof args?.project === 'string' && args.project.trim() ? args.project.trim() : '.'
      const root = resolvePath(baseCwd, requested)
      if (action === 'get' || action === 'refresh') {
        const result = action === 'refresh' ? await projectCache.refresh(root) : await projectCache.get(root)
        return formatProjectResult(result, action)
      }
      if (action === 'dependents') {
        const result = await projectCache.dependents(root, args?.files)
        const directSet = new Set(result.direct || [])
        const indirect = (result.transitive || []).filter((file) => !directSet.has(file))
        const lines = [
          `依赖查询（${result.files.join('、') || '未指定文件'}）：`,
          `直接依赖它的文件（${result.direct.length}）：${result.direct.join('、') || '无'}`,
          `间接受影响的文件（${indirect.length}）：${indirect.join('、') || '无'}`,
        ]
        const changedText = describeChanged(result.changed)
        if (changedText) lines.push(`缓存校验发现文件变化：${changedText}。`)
        if (result.warning) lines.push(result.warning)
        if (result.invalidated?.length) lines.push(`已自动失效 ${result.invalidated.length} 条旧摘要。`)
        if (result.notes?.length) {
          lines.push(`相关有效知识（${result.notes.length} 条）：`)
          for (const note of result.notes.slice(0, 15)) lines.push(`- [${note.id}] ${note.text}`)
        }
        lines.push('只读这些受影响文件；修改公共组件后请运行相关测试。')
        return { message: lines.join('\n'), ...result }
      }
      if (action === 'remember') {
        const result = await projectCache.remember(root, { text: args?.text, files: args?.files })
        const lines = [
          `已保存项目知识 [${result.note.id}]：${result.note.text}`,
          result.note.files?.length ? `关联文件：${result.note.files.join('、')}；这些文件或其依赖者变化时摘要会自动失效。` : '这是项目级摘要；项目文件发生变化时它会自动失效。',
        ]
        if (result.linkedDependents?.length) lines.push(`同时关联受影响的下游文件：${result.linkedDependents.join('、')}`)
        if (result.invalidated?.length) lines.push(`保存前已失效 ${result.invalidated.length} 条旧摘要。`)
        return { message: lines.join('\n'), ...result }
      }
      if (action === 'forget') {
        const result = await projectCache.forget(root, args?.id)
        return { message: result.removed > 0 ? `已删除 ${result.removed} 条项目摘要；剩余有效 ${result.notes.length} 条。` : '没有找到匹配的摘要 id。', ...result }
      }
      return { message: `未知 action：${action}；可用 get/refresh/dependents/remember/forget。` }
    },
  }), 'frugal: project_context tool')

  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    try {
      if (decision.kind !== 'accept') return decision
      if (decision.value !== undefined) return decision
      if (!result) return decision
      const hookSessionId = exec.agent?.session?.id ?? exec.agent?.id ?? 'global'
      // read 是豁免折叠的工具，但读取 thrift-spill 原文时单独记录“原文恢复次数”。
      if (
        exec.name === 'read'
        && !result.isError
        && isSpillPath(spillPathFromToolArgs(exec.arguments))
      ) {
        recordRestore(hookSessionId)
      }
      if (config.folding.exemptTools.includes(exec.name)) return decision
      const content = decision.content ?? result.content
      if (!Array.isArray(content)) return decision
      const originalLen = measureText(content)
      if (originalLen <= 0) return decision

      const sessionId = hookSessionId
      const sessionMode = modeOf(sessionId)
      const now = Date.now()
      const fullText = content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n\n')
      const toolArgs = exec.arguments ?? null
      const outputType = config.folding.structured
        ? detectOutputType({ toolName: exec.name, text: fullText, args: toolArgs })
        : null
      const taskText = state.tasks.get(exec.agent?.id) || state.tasks.get(sessionId) || ''
      const taskType = sessionMode === 'adaptive'
        ? classifyTaskType({ taskText, toolName: exec.name, args: toolArgs, outputType, isError: Boolean(result.isError) })
        : 'general'
      const folding = effectiveFolding(config, sessionMode, taskType)
      const dedupe = effectiveDedupe(config, sessionMode, taskType)
      const shouldTryFold = Boolean(folding.enabled && folding.maxToolChars > 0 && originalLen > folding.maxToolChars)

      const writeSpill = async () => {
        try {
          const dir = spillDir()
          await mkdir(dir, { recursive: true })
          const path = join(dir, `${now}-${sanitizeId(exec.callId)}.txt`)
          await writeFile(path, `# ${exec.name} @ ${new Date(now).toISOString()}\n\n${fullText}`, 'utf8')
          if (Date.now() - lastSpillPrune > 3600000) {
            lastSpillPrune = Date.now()
            void pruneSpills(dir, config.spill).catch(() => {})
          }
          return path
        } catch {
          return ''
        }
      }
      const spillNote = (spillPath, detail) => spillPath
        ? `\n\n[... dsh-frugal 已折叠 ${detail}；全文 ${fullText.length} 字符：${spillPath}，可用 read 的 offset/limit 按行读取 ...]\n\n`
        : `\n\n[... dsh-frugal 已折叠 ${detail}；落盘失败，需要细节请缩短输出后重跑 ...]\n\n`

      // 错误结果不走普通折叠/去重：不做随便截断，而是使用安全错误折叠，
      // 保留错误摘要、关键堆栈、重复错误引用和尾部汇总，并同样落盘全文。
      if (result.isError) {
        if (!shouldTryFold) {
          recordObservation(sessionId, { originalChars: originalLen, finalChars: originalLen })
          return decision
        }
        const spillPath = await writeSpill()
        const markerFor = ({ removed, errors }) => spillNote(spillPath, `错误输出安全折叠（保留 ${errors} 条错误摘要与关键堆栈）`)
        const foldedError = foldErrorText(fullText, folding, markerFor)
        const nextContent = foldedError ? replaceTextBlocks(content, foldedError.text) : content
        const finalLen = measureText(nextContent)
        if (!foldedError || finalLen >= originalLen) {
          recordObservation(sessionId, { originalChars: originalLen, finalChars: originalLen })
          return decision
        }
        recordObservation(sessionId, { kind: 'fold', originalChars: originalLen, finalChars: finalLen })
        return {
          kind: 'accept',
          content: nextContent,
          ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
        }
      }

      let hash = ''
      const bucket = dedupe.enabled && dedupe.windowSec > 0 ? bucketFor(sessionId) : null
      if (bucket) {
        hash = hashText(fullText)
        const previous = bucket.get(hash)
        if (
          previous
          && previous.folded === false
          && originalLen >= 400
          && now - previous.at <= dedupe.windowSec * 1000
        ) {
          const note = `[... dsh-frugal 去重：与「${previous.tool}」在 ${new Date(previous.at).toLocaleTimeString('zh-CN')} 的输出完全相同，已省略 ${originalLen} 字符 ...]`
          recordObservation(sessionId, { kind: 'dedupe', originalChars: originalLen, finalChars: note.length })
          // Keep the original full copy as the reference: later duplicates in
          // the window may point at it too.
          return {
            kind: 'accept',
            content: [{ type: 'text', text: note }],
            ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
          }
        }
        if (bucket.size > 300) bucket.clear()
      }

      let next = content
      let folded = false
      let structured = false
      let strategy = null
      if (shouldTryFold) {
        const spillPath = await writeSpill()
        const markerFor = ({ removed, omitted, errors }) => {
          const detail = omitted > 0 ? `中间 ${omitted} 行` : `${removed} 字符`
          return spillNote(spillPath, `${detail}、保留 ${errors} 条错误/警告行`)
        }
        const structuredMarker = ({ removed, detail }) => spillNote(spillPath, `${detail || '结构摘要'}，移除约 ${removed} 字符`)

        if (config.folding.structured && outputType) {
          const candidate = foldStructured(fullText, {
            type: outputType,
            maxChars: folding.maxToolChars,
            headLines: folding.headLines,
            tailLines: folding.tailLines,
            maxErrorLines: folding.maxErrorLines,
            marker: structuredMarker,
          })
          if (candidate && candidate.finalChars < originalLen) {
            const structuredContent = replaceTextBlocks(content, candidate.text)
            if (measureText(structuredContent) < originalLen) {
              next = structuredContent
              folded = true
              structured = true
              strategy = candidate.strategy || outputType
            }
          }
        }
        if (!folded) {
          next = foldContent(content, folding, markerFor)
          folded = measureText(next) < originalLen
          strategy = outputType || 'terminal-log'
        }
      }

      if (bucket && hash) bucket.set(hash, { at: now, folded, tool: exec.name })

      const finalLen = folded ? measureText(next) : originalLen
      recordObservation(sessionId, {
        kind: folded ? 'fold' : null,
        structured: folded && structured,
        originalChars: originalLen,
        finalChars: finalLen,
      })
      if (!folded) return decision
      return {
        kind: 'accept',
        content: next,
        ...(decision.additionalContexts ? { additionalContexts: decision.additionalContexts } : {}),
      }
    } catch {
      return decision
    }
  })

  ctx.effect(() => ctx.commands.register({
    name: 'frugal',
    description: '成本纪律：查看或切换档位（off/lean/task/strict/adaptive），设置本会话回答字数上限',
    input: { hint: '[off|lean|task|strict|adaptive|budget <字数>|reset]' },
    handler: async (invocation) => {
      await loadStats()
      const sessionId = invocation.agent?.id
      const mode = modeOf(sessionId)
      const budget = budgetOf(sessionId)
      const folding = effectiveFolding(config, mode)
      const dedupe = effectiveDedupe(config, mode)
      const zh = config.language === 'zh'
      const foldingLabel = !folding.enabled
        ? (zh ? '关' : 'off')
        : mode === 'adaptive'
          ? (zh ? '按任务类型自动调整' : 'adapts per task')
          : `>${folding.maxToolChars} ${zh ? '字符' : 'chars'}`
      const dedupeLabel = mode === 'adaptive'
        ? (config.dedupe.enabled
            ? (zh ? '简单问答/网页修改沿用设置，其余任务强制关' : 'config-driven for Q&A/web edits, off for conservative tasks')
            : (zh ? '关（保守任务强制关）' : 'off (forced off for conservative tasks)'))
        : dedupe.enabled ? `${dedupe.windowSec}s` : (zh ? '关' : 'off')
      const stat = publicCounters(shared.sessions.get(sessionId ?? 'global') ?? emptyCounters())
      const args = parseArgs(invocation.rawInput)
      const [verb, value] = args.split(/\s+/)
      const enabledRules = RULE_IDS.filter((id) => config.rules[id]).length

      if (!args) {
        const lines = zh
          ? [
              `节俭纪律：${modeLabel(mode, 'zh')}（off / lean / task / strict / adaptive）`,
              `已启用规则：${enabledRules}/${RULE_IDS.length} 条；折叠：${foldingLabel}；去重：${dedupeLabel}`,
              mode === 'task' ? '任务模式：折叠阈值 ≥20000、关去重、忽略字数预算，优先完成度与准确度。' : '',
              mode === 'adaptive' ? '自适应模式：按任务文本、工具名、参数、输出类型与失败状态确定性分类（简单问答/网页修改/多文件重构/Debug/测试/Git 操作/数据分析/复杂项目开发）；无法判定时采用通用保守策略，不额外调用模型。' : '',
              `回答预算：${budget > 0 ? `≤ ${budget} 字` : '不限制'}`,
              `本会话累计：折叠 ${stat.folds} 次（结构化 ${stat.structured} 次）、去重 ${stat.dedupes} 次、原文恢复 ${stat.restores} 次、少送入上下文 ${stat.savedChars} 字符（约 ${stat.tokensSaved} Token，按 3 字符/Token 估算）`,
              '用法：/frugal off|lean|task|strict|adaptive | /frugal budget 300 | /frugal reset',
              '开关和阈值在「设置 → 节俭纪律」里调。',
            ]
          : [
              `Frugal discipline: ${modeLabel(mode, 'en')} (off / lean / task / strict / adaptive)`,
              `Rules enabled: ${enabledRules}/${RULE_IDS.length}; folding: ${foldingLabel}; dedupe: ${dedupeLabel}`,
              mode === 'task' ? 'Task mode: fold threshold >= 20000, dedupe off, answer budget ignored; completion and accuracy first.' : '',
              mode === 'adaptive' ? 'Adaptive mode: deterministically classify simple Q&A, web edits, multi-file refactors, debug, tests, git operations, data analysis, or complex development from task text, tool, arguments, output type, and failure state; use the conservative general policy when unsure, with no extra model call.' : '',
              `Answer budget: ${budget > 0 ? `<= ${budget} chars` : 'none'}`,
              `This session: ${stat.folds} fold(s) (${stat.structured} structured), ${stat.dedupes} dedupe(s), ${stat.restores} spill restore(s), about ${stat.savedChars} chars kept out of context (~${stat.tokensSaved} tokens estimated at 3 chars/token)`,
              'Usage: /frugal off|lean|task|strict|adaptive | /frugal budget 300 | /frugal reset',
              'Toggles and thresholds live in Settings -> Frugal discipline.',
            ]
        return { kind: 'success', text: lines.filter(Boolean).join('\n') }
      }

      if (verb === 'reset') {
        if (sessionId) {
          state.modes.delete(sessionId)
          state.budgets.delete(sessionId)
        }
        return { kind: 'success', text: zh ? '已恢复插件配置。' : 'Restored the plugin configuration.' }
      }

      if (verb === 'budget') {
        const nextBudget = Number.parseInt(value ?? '', 10)
        if (!Number.isFinite(nextBudget) || nextBudget < 0) {
          return { kind: 'error', text: zh ? '用法：/frugal budget 300（0 表示不限制）' : 'Usage: /frugal budget 300 (0 means no limit)' }
        }
        if (sessionId) state.budgets.set(sessionId, nextBudget)
        return {
          kind: 'success',
          text: nextBudget > 0
            ? (zh ? `本会话回答预算：${nextBudget} 字。` : `Answer budget for this session: ${nextBudget} characters.`)
            : (zh ? '已取消本会话回答预算。' : 'Answer budget removed for this session.'),
        }
      }

      if (MODES.includes(verb)) {
        if (sessionId) state.modes.set(sessionId, verb)
        return {
          kind: 'success',
          text: zh
            ? `本会话节俭档位：${modeLabel(verb, 'zh')}（下一步生效）。`
            : `Frugal mode for this session: ${modeLabel(verb, 'en')} (effective from the next step).`,
        }
      }

      return { kind: 'error', text: zh ? '未知参数，用法：/frugal [off|lean|task|strict|adaptive|budget <字数>|reset]' : 'Unknown argument. Usage: /frugal [off|lean|task|strict|adaptive|budget <n>|reset]' }
    },
  }), 'frugal: /frugal command')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/frugal',
    // DSH >= 0.2.3 gates this route at the host admission layer.
    auth: 'required',
    handler: async (req, res) => {
      const base = `http://${String(req.headers?.host || '127.0.0.1')}`
      let url
      try {
        url = new URL(String(req.url || '/'), base)
      } catch {
        sendJson(res, 400, { ok: false, message: 'bad url' })
        return
      }
      if (url.pathname !== '/frugal/api') {
        sendJson(res, 404, { ok: false, message: 'not found' })
        return
      }

      if (req.method === 'GET') {
        await loadStats()
        const sessions = [...shared.sessions.entries()].map(([id, stat]) => ({ id, ...publicCounters(stat) })).sort((a, b) => b.savedChars - a.savedChars).slice(0, 8)
        // ?session=<id>：只看一个会话的折叠/去重收益，面板按会话取数用。
        const wanted = url.searchParams.get('session')
        const wantedStat = wanted ? publicCounters(shared.sessions.get(wanted) ?? emptyCounters()) : undefined
        sendJson(res, 200, {
          ok: true,
          settings: plainConfig(config),
          defaults: plainConfig(resolveConfig({})),
          rules: RULES.map((rule) => ({ id: rule.id, zh: rule.zh, en: rule.en, descZh: rule.descZh, descEn: rule.descEn })),
          stats: {
            ...publicCounters(shared.totals),
            sessions,
            persisted: true,
            ...(wantedStat ? { session: { id: wanted, ...wantedStat } } : {}),
          },
          canEdit: Boolean(configEditor && entry),
        })
        return
      }

      if (req.method === 'POST') {
        if (!configEditor || !entry) {
          sendJson(res, 409, { ok: false, message: '当前 profile 没有可用的配置编辑服务，请直接改 cordis.patch.yml' })
          return
        }
        let body
        try {
          body = await readJsonBody(req, 128 * 1024)
        } catch (error) {
          sendJson(res, 400, { ok: false, message: String(error?.message || error) })
          return
        }
        const current = plainConfig(config)
        const incoming = body && typeof body.settings === 'object' && !Array.isArray(body.settings) ? body.settings : {}
        const objectOr = (value, fallback) => value && typeof value === 'object' && !Array.isArray(value) ? { ...fallback, ...value } : fallback
        const next = resolveConfig({
          ...current,
          ...incoming,
          rules: objectOr(incoming.rules, current.rules),
          folding: objectOr(incoming.folding, current.folding),
          dedupe: objectOr(incoming.dedupe, current.dedupe),
          spill: objectOr(incoming.spill, current.spill),
          project: objectOr(incoming.project, current.project),
        })
        const desired = plainConfig(next)
        try {
          await configEditor.edit(entry, (current) => ({ ...current, ...desired }))
          sendJson(res, 200, { ok: true, settings: desired })
        } catch (error) {
          sendJson(res, 500, { ok: false, message: String(error?.message || error) })
        }
        return
      }

      sendJson(res, 405, { ok: false, message: 'method not allowed' })
    },
  }), 'frugal: /frugal/api')
}
