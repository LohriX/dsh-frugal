import test from 'node:test'
import assert from 'node:assert/strict'
import { ADAPTIVE_POLICIES, adaptiveDedupe, adaptiveFolding, classifyTaskType, policyFor, taskTypeLabel } from '../lib/adaptive.js'
import { foldErrorText } from '../lib/error-fold.js'

const base = {
  folding: { enabled: true, structured: true, maxToolChars: 12000, headLines: 40, tailLines: 16, maxErrorLines: 30, exemptTools: [] },
  dedupe: { enabled: true, windowSec: 90 },
}

test('adaptive classification is deterministic and covers all six task types', () => {
  assert.equal(classifyTaskType({ taskText: '一句话解释什么是前缀缓存', toolName: 'read' }), 'simple-qa')
  assert.equal(classifyTaskType({ taskText: '把登录页面按钮改成蓝色', toolName: 'edit', args: { path: 'src/Login.tsx' } }), 'web-edit')
  assert.equal(classifyTaskType({ taskText: '重构这几个文件，提取公共组件', toolName: 'edit', args: { path: 'src/a.ts' } }), 'multi-file-refactor')
  assert.equal(classifyTaskType({ taskText: '修复登录接口报错', toolName: 'pwsh', args: { command: 'npm test' } }), 'debug')
  assert.equal(classifyTaskType({ taskText: '分析这个 CSV 的异常值，保留统计摘要', toolName: 'pwsh', args: { path: 'sales.csv' }, outputType: 'csv' }), 'data-analysis')
  assert.equal(classifyTaskType({ taskText: '从零搭建一个全栈项目架构', toolName: 'edit' }), 'complex-dev')
  assert.equal(classifyTaskType({ outputType: 'test-report', toolName: 'pwsh' }), 'debug')
})

test('adaptive policies tighten simple tasks and protect accuracy for debug/complex work', () => {
  const simple = adaptiveFolding(base, 'simple-qa')
  assert.equal(simple.maxToolChars, 4000)
  assert.ok(simple.headLines <= 24)
  assert.equal(adaptiveDedupe(base, 'simple-qa').enabled, true)

  const web = adaptiveFolding(base, 'web-edit')
  assert.equal(web.maxToolChars, 12000)
  assert.equal(adaptiveDedupe(base, 'web-edit').enabled, true)

  const refactor = adaptiveFolding(base, 'multi-file-refactor')
  assert.equal(refactor.maxToolChars, 20000)
  assert.equal(adaptiveDedupe(base, 'multi-file-refactor').enabled, false)

  const debug = adaptiveFolding(base, 'debug')
  assert.equal(debug.maxToolChars, 30000)
  assert.equal(debug.maxErrorLines, 80)
  assert.equal(adaptiveDedupe(base, 'debug').enabled, false)

  const data = adaptiveFolding(base, 'data-analysis')
  assert.equal(data.maxToolChars, 16000)
  assert.equal(adaptiveDedupe(base, 'data-analysis').enabled, false)

  const complex = adaptiveFolding(base, 'complex-dev')
  assert.equal(complex.maxToolChars, 24000)
  assert.equal(adaptiveDedupe(base, 'complex-dev').enabled, false)
})

test('conservative adaptive policies respect a larger user threshold and disabled folding stays disabled', () => {
  const larger = {
    folding: { ...base.folding, maxToolChars: 50000, headLines: 100 },
    dedupe: base.dedupe,
  }
  assert.equal(adaptiveFolding(larger, 'debug').maxToolChars, 50000)
  assert.equal(adaptiveFolding(larger, 'complex-dev').headLines, 100)
  const off = { folding: { ...base.folding, enabled: false }, dedupe: base.dedupe }
  assert.equal(adaptiveFolding(off, 'simple-qa').enabled, false)
  assert.equal(policyFor('debug').label, 'Debug')
})

test('adaptive classification distinguishes tests, git operations, failures, web files and unknown work', () => {
  assert.equal(classifyTaskType({ taskText: '运行测试', toolName: 'bash', args: { command: 'npm test' } }), 'debug')
  assert.equal(classifyTaskType({ taskText: '给登录模块补测试', toolName: 'edit', args: { path: 'test/login.test.ts' } }), 'debug')
  assert.equal(classifyTaskType({ taskText: 'write unit tests for the cache', toolName: 'edit', args: { path: 'src/cache.ts' } }), 'debug')
  assert.equal(classifyTaskType({ taskText: '测试报告里为什么有失败', toolName: 'read', args: { path: 'report.txt' } }), 'debug')
  assert.equal(classifyTaskType({ taskText: '提交改动', toolName: 'bash', args: { command: 'git commit -am fix' } }), 'git')
  assert.equal(classifyTaskType({ taskText: '查看差异', toolName: 'pwsh', args: { command: 'git diff HEAD~1' } }), 'git')
  assert.equal(classifyTaskType({ taskText: '检查当前分支', toolName: 'git', args: { path: 'status' } }), 'git')
  assert.equal(classifyTaskType({ taskText: '重构后查看差异', toolName: 'pwsh', args: { command: 'git diff' }, outputType: 'git-diff' }), 'git')
  assert.equal(classifyTaskType({ taskText: '一句话说明什么是缓存', toolName: 'read', args: { path: 'README.md' }, isError: true }), 'debug')
  assert.equal(classifyTaskType({ taskText: '把登录页面按钮改成蓝色', toolName: 'edit', args: { path: 'src/Login.tsx' } }), 'web-edit')
  assert.equal(classifyTaskType({ taskText: '调整这个文件', toolName: 'edit', args: { path: 'styles/main.css' } }), 'web-edit')
  assert.equal(classifyTaskType({ taskText: '为什么按钮不显示', toolName: 'edit', args: { path: 'src/Button.tsx' } }), 'debug')
  assert.equal(classifyTaskType({ taskText: 'Why is the button not working?', toolName: 'edit', args: { path: 'src/Button.tsx' } }), 'debug')
  assert.equal(classifyTaskType({ taskText: '什么是 React？', toolName: 'web_search', args: { query: 'React' } }), 'simple-qa')
  assert.equal(classifyTaskType({ taskText: '解释 src/cache.ts 的实现', toolName: 'read', args: { path: 'src/cache.ts' } }), 'simple-qa')
  assert.equal(classifyTaskType({ taskText: '优化排序函数', toolName: 'edit', args: { path: 'src/sort.py' } }), 'general')
  assert.equal(classifyTaskType({ taskText: '优化排序函数', toolName: 'bash', args: { command: 'python sort.py' } }), 'general')
  assert.equal(classifyTaskType({ taskText: '上线生产环境', toolName: 'bash', args: { command: 'deploy prod' } }), 'general')
  assert.equal(classifyTaskType({ taskText: '整理这个对象', toolName: 'read', args: { path: 'config.json' }, outputType: 'json' }), 'general')
  assert.equal(classifyTaskType({ toolName: 'read', args: { path: 'src/cache.ts' } }), 'general')
  assert.equal(classifyTaskType({ toolName: 'web_search', args: { query: 'cache' } }), 'simple-qa')
})

test('output structure and failure state outrank incidental task keywords', () => {
  assert.equal(classifyTaskType({
    taskText: '分析 sales.csv 中的失败订单',
    toolName: 'read',
    args: { path: 'sales.csv' },
    outputType: 'csv',
  }), 'data-analysis')
  assert.equal(classifyTaskType({
    taskText: '帮我优化库存计算逻辑',
    toolName: 'read',
    args: { path: 'inventory.json' },
    outputType: 'json',
  }), 'general')
  assert.equal(classifyTaskType({
    taskText: '重构后查看差异',
    toolName: 'pwsh',
    args: { command: 'git diff' },
    outputType: 'git-diff',
  }), 'git')
  assert.equal(classifyTaskType({
    taskText: '把按钮颜色改浅一点',
    toolName: 'edit',
    args: { path: 'src/Button.tsx' },
    isError: true,
  }), 'debug')
})

test('classification is deterministic and unknown or malformed inputs use the conservative general policy', () => {
  const samples = [
    {},
    { taskText: '优化库存逻辑', toolName: 'edit', args: { path: 'src/inventory.py' } },
    { taskText: '修复接口报错', toolName: 'pwsh', args: { command: 'npm test' } },
    { taskText: '分析 CSV 异常值', toolName: 'pwsh', args: { path: 'sales.csv' }, outputType: 'csv' },
    { taskText: '查看差异', toolName: 'pwsh', args: { command: 'git diff' }, outputType: 'git-diff' },
  ]
  for (const sample of samples) {
    const first = classifyTaskType(sample)
    assert.equal(classifyTaskType(sample), first)
  }
  assert.equal(classifyTaskType(), 'general')
  assert.equal(classifyTaskType({ taskText: null, toolName: null, args: null, outputType: null }), 'general')
  assert.deepEqual(Object.keys(ADAPTIVE_POLICIES).sort(), [
    'complex-dev', 'data-analysis', 'debug', 'general', 'git', 'multi-file-refactor', 'simple-qa', 'web-edit',
  ])
  for (const key of ['unknown-task', 'toString', 'constructor', '__proto__', '', null, undefined]) {
    assert.equal(policyFor(key), ADAPTIVE_POLICIES.general)
  }
  assert.equal(taskTypeLabel('unknown-task'), '通用（保守）')
})

test('adaptive policy selection covers every task type with conservative fallback and fixed lower-risk profiles', () => {
  const expected = {
    'simple-qa': ['aggressive', 4000, 24, 8, 10],
    'web-edit': ['moderate', 12000, 36, 14, 20],
    'multi-file-refactor': ['conservative', 20000, 60, 24, 30],
    debug: ['conservative', 30000, 80, 40, 80],
    'data-analysis': ['aggressive', 16000, 40, 16, 20],
    'complex-dev': ['conservative', 24000, 80, 30, 40],
    git: ['conservative', 30000, 80, 40, 80],
    general: ['conservative', 20000, 60, 24, 30],
  }
  for (const [taskType, values] of Object.entries(expected)) {
    const policy = policyFor(taskType)
    assert.equal(policy.strategy, values[0], taskType)
    assert.deepEqual(
      [policy.maxToolChars, policy.headLines, policy.tailLines, policy.maxErrorLines],
      values.slice(1),
      taskType,
    )
    assert.ok(policy.label && policy.hint, taskType)
  }

  // 未知类型必须走保守策略，不能沿用普通网页修改的中度阈值。
  const unknown = adaptiveFolding(base, 'unknown-task')
  assert.equal(unknown.maxToolChars, 20000)
  assert.equal(unknown.maxErrorLines, 30)
  assert.equal(adaptiveDedupe(base, 'unknown-task').enabled, false)

  // 保守任务只会抬高用户阈值，不会把用户更保守的设置拉低。
  const tighter = {
    folding: { ...base.folding, maxToolChars: 3000, headLines: 8, tailLines: 4, maxErrorLines: 5 },
    dedupe: base.dedupe,
  }
  for (const taskType of ['multi-file-refactor', 'debug', 'git', 'general', 'complex-dev']) {
    const policy = policyFor(taskType)
    const effective = adaptiveFolding(tighter, taskType)
    assert.equal(effective.maxToolChars, policy.maxToolChars, taskType)
    assert.equal(effective.headLines, policy.headLines, taskType)
    assert.equal(effective.tailLines, policy.tailLines, taskType)
    assert.equal(effective.maxErrorLines, policy.maxErrorLines, taskType)
  }
  const larger = {
    folding: { ...base.folding, maxToolChars: 50000, headLines: 100, tailLines: 80, maxErrorLines: 120, exemptTools: ['read'] },
    dedupe: base.dedupe,
  }
  for (const taskType of ['multi-file-refactor', 'debug', 'git', 'general', 'complex-dev']) {
    const effective = adaptiveFolding(larger, taskType)
    assert.equal(effective.maxToolChars, 50000, taskType)
    assert.equal(effective.headLines, 100, taskType)
    assert.equal(effective.tailLines, 80, taskType)
    assert.equal(effective.maxErrorLines, 120, taskType)
    assert.deepEqual(effective.exemptTools, ['read'])
  }

  // 精简/适度/数据分析档位的有效参数由策略决定，且不能修改原配置对象。
  const before = JSON.stringify(base)
  const simple = adaptiveFolding(base, 'simple-qa')
  assert.equal(simple.maxToolChars, 4000)
  assert.equal(simple.maxToolChars < base.folding.maxToolChars, true)
  assert.notEqual(simple, base.folding)
  assert.deepEqual(base.folding.exemptTools, simple.exemptTools)
  assert.equal(simple.structured, base.folding.structured)
  const data = adaptiveFolding(base, 'data-analysis')
  assert.equal(data.maxToolChars, 16000)
  assert.equal(data.headLines, 40)
  const roomy = {
    folding: { ...base.folding, maxToolChars: 50000, headLines: 100, tailLines: 80, maxErrorLines: 120 },
    dedupe: base.dedupe,
  }
  assert.equal(adaptiveFolding(roomy, 'web-edit').maxToolChars, 12000)
  assert.equal(adaptiveFolding(roomy, 'data-analysis').maxToolChars, 16000)
  assert.equal(JSON.stringify(base), before)
})

test('adaptive dedupe follows config for simple/web work and is forced off for evidence-heavy tasks', () => {
  assert.equal(adaptiveDedupe(base, 'simple-qa').enabled, true)
  assert.equal(adaptiveDedupe(base, 'web-edit').enabled, true)
  assert.equal(adaptiveDedupe(base, 'simple-qa').windowSec, 90)
  for (const taskType of ['multi-file-refactor', 'debug', 'data-analysis', 'complex-dev', 'git', 'general', 'unknown-task']) {
    const effective = adaptiveDedupe(base, taskType)
    assert.equal(effective.enabled, false, taskType)
    assert.equal(effective.windowSec, 90, taskType)
  }
  const off = { ...base, dedupe: { enabled: false, windowSec: 45 } }
  for (const taskType of ['simple-qa', 'web-edit', 'debug']) {
    assert.equal(adaptiveDedupe(off, taskType).enabled, false, taskType)
    assert.equal(adaptiveDedupe(off, taskType).windowSec, 45, taskType)
  }
  const foldingOff = { folding: { ...base.folding, enabled: false }, dedupe: base.dedupe }
  for (const taskType of ['simple-qa', 'web-edit', 'data-analysis', 'debug', 'unknown-task']) {
    const effective = adaptiveFolding(foldingOff, taskType)
    assert.equal(effective.enabled, false, taskType)
    assert.equal(effective.maxErrorLines, base.folding.maxErrorLines, taskType)
  }
})

test('error folding preserves summaries, key application stack frames, repeats and tail with spill marker', () => {
  const lines = []
  for (let i = 0; i < 900; i += 1) lines.push(`[INFO] step ${i} ` + 'x'.repeat(110))
  const summary = 'ERROR: database connection refused'
  lines[100] = summary
  lines[101] = '    at connect (/app/src/db.js:42:5)'
  lines[102] = '    at async openPool (/app/src/pool.js:18:3)'
  lines[103] = '    at processTicksAndRejections (node:internal/process/task_queues:95:5)'
  lines[104] = '    at async main (/app/node_modules/runner/index.js:9:1)'
  lines[200] = 'ERROR: request 123 failed'
  lines[300] = 'ERROR: request 456 failed'
  lines[500] = 'WARN: cache warmup skipped'
  lines[899] = 'Process exited with code 1'
  const original = lines.join('\n')
  const seen = []
  const folded = foldErrorText(original, { maxToolChars: 5000, headLines: 24, tailLines: 14, maxErrorLines: 40 }, (info) => {
    seen.push(info)
    return '\n[... spill marker ...]\n'
  })
  assert.ok(folded)
  assert.ok(seen.length >= 1)
  assert.ok(folded.text.includes(summary))
  assert.ok(folded.text.includes('/app/src/db.js:42:5'))
  assert.ok(folded.text.includes('/app/src/pool.js:18:3'))
  assert.ok(folded.text.includes('重复错误'))
  assert.ok(folded.text.includes('WARN: cache warmup skipped'))
  assert.ok(folded.text.includes('Process exited with code 1'))
  assert.ok(folded.text.includes('spill marker'))
  assert.ok(folded.text.length < original.length)
  assert.equal(folded.removed, original.length - folded.text.length)
})

test('error folding keeps a non-keyword error summary via head/tail and refuses pointless short folds', () => {
  const lines = Array.from({ length: 500 }, (_, i) => `line ${i} ` + 'z'.repeat(100))
  lines[250] = 'the upstream service rejected our credentials'
  const folded = foldErrorText(lines.join('\n'), { maxToolChars: 3000, headLines: 20, tailLines: 12, maxErrorLines: 20 }, () => '\n[...path...]\n')
  assert.ok(folded)
  assert.ok(folded.text.includes('line 0 '))
  assert.ok(folded.text.includes('line 499 '))
  assert.ok(folded.text.includes('path'))
  assert.equal(foldErrorText('short error', { maxToolChars: 3000 }, () => ''), null)
})
