/**
 * adaptive 档位：不调用模型，只按用户任务文本、工具名、参数和输出类型
 * 做确定性分类，再选择折叠阈值与去重策略。
 */

export const ADAPTIVE_POLICIES = {
  'simple-qa': {
    label: '简单问答',
    hint: '严格精简：更早折叠，保留头尾与关键错误',
    strategy: 'aggressive',
    maxToolChars: 4000,
    headLines: 24,
    tailLines: 8,
    maxErrorLines: 10,
    dedupe: 'config',
  },
  'web-edit': {
    label: '普通网页修改',
    hint: '适度折叠：兼顾上下文与成本',
    strategy: 'moderate',
    maxToolChars: 12000,
    headLines: 36,
    tailLines: 14,
    maxErrorLines: 20,
    dedupe: 'config',
  },
  'multi-file-refactor': {
    label: '多文件重构',
    hint: '保守折叠：保留更多上下文，关闭去重',
    strategy: 'conservative',
    maxToolChars: 20000,
    headLines: 60,
    tailLines: 24,
    maxErrorLines: 30,
    dedupe: false,
  },
  debug: {
    label: 'Debug',
    hint: '保留完整错误证据：放宽阈值、保留关键堆栈、关闭去重',
    strategy: 'conservative',
    maxToolChars: 30000,
    headLines: 80,
    tailLines: 40,
    maxErrorLines: 80,
    dedupe: false,
  },
  'data-analysis': {
    label: '数据分析',
    hint: '保留统计信息和异常值；JSON/CSV 走结构摘要',
    strategy: 'aggressive',
    maxToolChars: 16000,
    headLines: 40,
    tailLines: 16,
    maxErrorLines: 20,
    dedupe: false,
  },
  'complex-dev': {
    label: '复杂项目开发',
    hint: '优先准确性：阈值不低于 24000，保留更多行，关闭去重',
    strategy: 'conservative',
    maxToolChars: 24000,
    headLines: 80,
    tailLines: 30,
    maxErrorLines: 40,
    dedupe: false,
  },
  git: {
    label: 'Git 操作',
    hint: '保留关键差异与变更统计：放宽阈值、保留错误上下文、关闭去重',
    strategy: 'conservative',
    maxToolChars: 30000,
    headLines: 80,
    tailLines: 40,
    maxErrorLines: 80,
    dedupe: false,
  },
  general: {
    label: '通用（保守）',
    hint: '无法确定任务类型：采用保守折叠，关闭去重',
    strategy: 'conservative',
    maxToolChars: 20000,
    headLines: 60,
    tailLines: 24,
    maxErrorLines: 30,
    dedupe: false,
  },
}

const DATA_RE = /(?:\b(?:csv|tsv|xlsx?|excel|pandas|dataframe|parquet|sql|jq|pivot|analytics|statistics|dataset)\b|数据分析|数据统计|统计信息|统计摘要|汇总|报表|图表|分析数据|\.(?:csv|tsv|xlsx?|parquet)\b)/i
const DEBUG_RE = /(?:\b(?:debug|debugging|bug|error|errors|exception|traceback|stack\s*trace|panic|failed|failing|failure|assertion|regression|crash|timeout|broken|not\s+working|not\s+showing|doesn'?t\s+work|does\s+not\s+work)\b|报错|错误|异常|崩溃|调试|修复|排查|失败|超时|回归|定位问题|测试失败|不显示|不生效|没反应|无法正常工作)/i
const STRONG_DEBUG_RE = /(?:\b(?:debug|debugging|bug|error|errors|exception|traceback|stack\s*trace|panic|failed|failing|failure|assertion|crash|broken|not\s+working|not\s+showing|doesn'?t\s+work|does\s+not\s+work)\b|报错|错误|崩溃|调试|修复|排查|失败|定位问题|测试失败|不显示|不生效|没反应|无法正常工作)/i
const COMPLEX_RE = /(?:\b(?:full[-\s]?stack|complex\s+project|entire\s+project|architecture|scaffold|monorepo|production[-\s]?grade|end[-\s]?to[-\s]?end)\b|完整项目|复杂项目|全栈|架构|从零|新项目|多模块|大型项目|生产级|端到端|整个项目)/i
const REFACTOR_RE = /(?:\b(?:refactor|refactoring|rename|multi[-\s]?file|migrate|migration|extract\s+shared|move\s+files|batch\s+replace)\b|重构|重命名|多文件|拆分|提取公共|抽取公共|迁移|批量修改|批量替换|跨文件)/i
const SIMPLE_RE = /(?:\b(?:what\s+is|what's|explain|why|translate|quick\s+question|hello|hi\b|how\s+do\s+i\s+say)\b|简单问|一句话|是什么|什么是|为什么|解释一下|解释|翻译|问候|随口问)/i
const WEB_RE = /(?:\b(?:html|css|scss|react|vue|svelte|frontend|front[-\s]?end|component|button|layout|style|styles|website|webpage|dom)\b|页面|网页|前端|样式|布局|组件|按钮|界面|网站)/i
const TEST_CMD_RE = /(?:^|[\s;&|])(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?test\b|\b(?:pytest|vitest|jest|mocha|ava|tap|phpunit|rspec)\b|\b(?:cargo|go)\s+test\b|\b(?:node\s+--test|dotnet\s+test|mvn\s+test|gradle\s+test)\b/i
const TEST_TASK_RE = /(?:\b(?:run|write|add|fix|debug|update|check|rerun|re-run)\s+(?:the\s+|all\s+|some\s+)?(?:unit\s+|integration\s+|e2e\s+|end[-\s]?to[-\s]?end\s+|regression\s+)?tests?\b|\btest\s+(?:suite|report|runner|case|coverage|fixture)\b|运行测试|跑测试|重跑测试|写(?:个|一个)?(?:单元|集成|回归)?测试|补(?:充)?(?:单元|集成|回归)?测试|添加测试|测试用例|测试覆盖|测试失败|测试报告)/i
const GIT_CMD_RE = /(?:^|[\s;&|])git(?:\s|$)/i
const GIT_TASK_RE = /(?:\bgit\b|\b(?:commit(?:ting)?|stash|rebase|cherry-pick|merge\s+(?:conflict|branch)|pull\s+request|push\s+(?:branch|changes))\b|提交代码|提交改动|提交更改|暂存更改|解决冲突|合并分支|切换分支|创建分支|拉取代码|推送代码|查看差异|查看改动|版本回滚)/i
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|c|cc|cpp|h|hpp|cs|php|rb|swift|kt|scala|css|scss|less|html?|md|json|ya?ml)$/i
const WEB_FILE_RE = /\.(?:html?|css|scss|sass|less|jsx|tsx|vue|svelte)$/i
const READ_ONLY_TOOL_RE = /^(?:read|grep|glob|search|web_search|web_fetch|skill|memo|list)/

function argsText(args) {
  if (args == null) return ''
  if (typeof args === 'string') return args
  if (typeof args !== 'object') return String(args)
  const bits = []
  for (const key of ['command', 'cmd', 'script', 'path', 'file_path', 'filePath', 'files', 'pattern', 'query', 'url', 'name']) {
    const value = args[key]
    if (typeof value === 'string') bits.push(value)
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string') bits.push(item)
        else if (item && typeof item === 'object' && typeof item.path === 'string') bits.push(item.path)
      }
    }
  }
  if (bits.length === 0) {
    try { bits.push(JSON.stringify(args)) } catch { /* ignore */ }
  }
  return bits.join(' ').slice(0, 8000)
}

/**
 * 分类只依赖确定性的文本/工具/输出线索，不发起任何模型调用。
 * 证据不明确时返回 conservative 的 general，而不是默认采用中度压缩。
 * 返回 ADAPTIVE_POLICIES 的键之一。
 */
export function classifyTaskType({ taskText = '', toolName = '', args = null, outputType = null, isError = false } = {}) {
  const task = String(taskText || '').slice(0, 12000)
  const at = argsText(args)
  const tool = String(toolName || '').toLowerCase()
  const haystack = `${task}\n${at}`

  // 真实失败结果优先走 Debug：保留错误证据比压缩额度更重要。
  if (isError || outputType === 'test-report') return 'debug'
  if (outputType === 'git-diff') return 'git'
  if (TEST_CMD_RE.test(at) || TEST_TASK_RE.test(task) || tool === 'test' || tool.startsWith('test_')) return 'debug'
  // 输出结构比任务里的偶发关键词更可靠；CSV 数据本身应按数据分析处理。
  if (outputType === 'csv' || outputType === 'tsv') return 'data-analysis'
  if (STRONG_DEBUG_RE.test(haystack)) return 'debug'
  if (DATA_RE.test(haystack)) return 'data-analysis'
  if (DEBUG_RE.test(haystack)) return 'debug'
  if (COMPLEX_RE.test(task)) return 'complex-dev'
  if (tool === 'git' || tool.startsWith('git_') || tool.startsWith('git-') || GIT_CMD_RE.test(at) || GIT_TASK_RE.test(task)) return 'git'
  if (REFACTOR_RE.test(haystack)) return 'multi-file-refactor'
  if (SIMPLE_RE.test(task)) return 'simple-qa'
  if (WEB_RE.test(haystack) || WEB_FILE_RE.test(at)) return 'web-edit'

  const pathLike = /(?:^|[\s"'`])(?:[A-Za-z]:[\\/]|\.{0,2}[\\/])?[\w.@-]+(?:[\\/][\w.@-]+)+\.\w+|[\w.-]+\.(?:[cm]?[jt]sx?|vue|svelte|py|go|rs|java|css|scss|html?)\b/.exec(at)
  if (!task.trim() && READ_ONLY_TOOL_RE.test(tool) && !SOURCE_EXT_RE.test(at) && !pathLike) return 'simple-qa'
  // 明确的网页/前端线索已在上方处理；其余代码编辑或无法判定的任务
  // 不应被当成普通网页修改而中度压缩。
  return 'general'
}

export function policyFor(taskType) {
  return Object.prototype.hasOwnProperty.call(ADAPTIVE_POLICIES, taskType)
    ? ADAPTIVE_POLICIES[taskType]
    : ADAPTIVE_POLICIES.general
}

/**
 * 生成 adaptive 模式下的有效折叠参数。
 * - conservative 策略不会低于用户设置的阈值/行数（下限值）。
 * - aggressive/moderate 策略使用自己的上限，确保简单任务真的更省。
 * - 只在 folding.enabled 时生效；返回新对象，不修改 config。
 */
export function adaptiveFolding(config, taskType) {
  const policy = policyFor(taskType)
  const base = config.folding
  const folding = { ...base, exemptTools: base.exemptTools }
  if (!base.enabled) return folding
  if (policy.strategy === 'conservative') {
    folding.maxToolChars = Math.max(base.maxToolChars, policy.maxToolChars)
    folding.headLines = Math.max(base.headLines, policy.headLines)
    folding.tailLines = Math.max(base.tailLines, policy.tailLines)
    folding.maxErrorLines = Math.max(base.maxErrorLines, policy.maxErrorLines)
  } else {
    // aggressive / moderate 使用固定策略值；adaptive 模式下由策略接管
    // 阈值，避免用户的普通档配置把数据分析等场景拉回过早折叠。
    folding.maxToolChars = policy.maxToolChars
    folding.headLines = policy.headLines
    folding.tailLines = policy.tailLines
    folding.maxErrorLines = policy.maxErrorLines
  }
  return folding
}

export function adaptiveDedupe(config, taskType) {
  const policy = policyFor(taskType)
  if (policy.dedupe === false) return { enabled: false, windowSec: config.dedupe.windowSec }
  return { enabled: config.dedupe.enabled, windowSec: config.dedupe.windowSec }
}

export function taskTypeLabel(taskType) {
  return policyFor(taskType).label
}
