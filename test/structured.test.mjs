import test from 'node:test'
import assert from 'node:assert/strict'

import { detectOutputType, foldStructured } from '../lib/structured.js'

function assertFoldContract(result, original, maxChars) {
  assert.ok(result, 'expected foldStructured to return a result')
  assert.equal(result.originalChars, original.length)
  assert.equal(result.finalChars, result.text.length)
  assert.ok(result.text.length < original.length, 'folded text must be shorter than the original')
  assert.equal(result.removed, original.length - result.text.length)
  assert.ok(result.removed > 0)
  assert.equal(typeof result.detail, 'string')
  assert.ok(result.detail.length > 0)
  if (maxChars != null) assert.ok(result.text.length <= maxChars, `expected ${result.text.length} <= ${maxChars}`)
}

test('detectOutputType：按顺序与内容识别主要输出类型', () => {
  const diff = 'diff --git a/a.js b/a.js\n--- a/a.js\n+++ b/a.js\n@@ -1 +1 @@\n-const a = 1\n+const a = 2\n'
  // git diff 优先于工具名/命令里的 test 提示
  assert.equal(
    detectOutputType({ toolName: 'bash', text: diff, args: JSON.stringify({ command: 'npm test' }) }),
    'git-diff',
  )
  // 测试命令提示优先于后续 JSON 检测
  assert.equal(
    detectOutputType({ toolName: 'bash', text: '{"tests": 1}', args: { command: 'npm test' } }),
    'test-report',
  )
  assert.equal(detectOutputType({ toolName: 'read', text: '{"a":1,"b":[2,3]}', args: { file_path: 'data.json' } }), 'json')
  assert.equal(detectOutputType({ toolName: 'read', text: '  [1, 2, 3]  ' }), 'json')
  assert.equal(
    detectOutputType({ toolName: 'read', text: '<!DOCTYPE html><html><body><h1>Hi</h1></body></html>' }),
    'html',
  )
  assert.equal(
    detectOutputType({ toolName: 'read', text: '<div class="card"><h3>Hi</h3><p>body</p><form name="f"><input name="a"></form></div>' }),
    'html',
  )
  assert.equal(detectOutputType({ toolName: 'read', text: 'name,age\nAlice,30\nBob,25\n' }), 'csv')
  assert.equal(detectOutputType({ toolName: 'read', text: 'name\tage\nAlice\t30\nBob\t25\n' }), 'csv')
  assert.equal(
    detectOutputType({
      toolName: 'read',
      text: 'export const x = 1\nexport function f() {\n  return x\n}\n',
      args: JSON.stringify({ file_path: 'src/x.ts' }),
    }),
    'source',
  )
  assert.equal(
    detectOutputType({ toolName: 'read', text: 'def add(a, b):\n    return a + b\n\nclass Calc:\n    pass\n' }),
    'source',
  )
  assert.equal(
    detectOutputType({ toolName: 'bash', text: '2024-01-01 12:00:00 INFO start\n2024-01-01 12:00:01 ERROR fail\n' }),
    'terminal-log',
  )
  assert.equal(detectOutputType({ toolName: 'bash', text: 'plain output with no structure' }), null)
  assert.equal(detectOutputType({ toolName: 'bash', text: 'plain output', args: { command: 'cat latest.log' } }), null)
  // 工具名/命令含 test 的其他命令
  assert.equal(
    detectOutputType({ toolName: 'run_tests', text: 'some output\nmore output' }),
    'test-report',
  )
  assert.equal(
    detectOutputType({ toolName: 'bash', text: 'some output\nmore output', args: { command: 'cargo test --lib' } }),
    'test-report',
  )
})

test('detectOutputType：普通日志/句子/坏 JSON 不误判；短文本与 terminal-log 折叠返回 null', () => {
  const log =
    '2024-01-01 12:00:00 INFO server started, listening on port 3000\n2024-01-01 12:00:01 WARN slow request, took 1200ms\n'
  assert.equal(detectOutputType({ toolName: 'bash', text: log }), 'terminal-log')
  assert.notEqual(detectOutputType({ toolName: 'bash', text: log }), 'json')
  assert.notEqual(detectOutputType({ toolName: 'bash', text: log }), 'csv')

  const braceLog = '2024-01-01 12:00:00 INFO request body {"a": 1, "b": 2}\n2024-01-01 12:00:01 INFO done'
  assert.equal(detectOutputType({ toolName: 'bash', text: braceLog }), 'terminal-log')
  assert.notEqual(detectOutputType({ toolName: 'bash', text: braceLog }), 'json')
  assert.notEqual(detectOutputType({ toolName: 'bash', text: braceLog }), 'csv')

  const prose = 'Hello, world!\nThis is a simple sentence, with a comma.\nAnother, shorter, line.'
  assert.equal(detectOutputType({ text: prose }), null)
  assert.equal(detectOutputType({ text: 'Alice, Bob, and Carol went home.\nDave, Eve, and Frank stayed.' }), null)

  // 坏 JSON 不能被误判成 JSON 或 CSV
  const badJson = '{"a": 1,\n "b": 2,\n oops}'
  assert.notEqual(detectOutputType({ text: badJson }), 'json')
  assert.notEqual(detectOutputType({ text: badJson }), 'csv')

  // 日志里出现代码词也不算 source
  const logWithCodeWords =
    '2024-01-01 12:00:00 ERROR function foo() failed\n2024-01-01 12:00:01 INFO export const x = 1\n'
  assert.equal(detectOutputType({ toolName: 'bash', text: logWithCodeWords }), 'terminal-log')

  // 短文本：不超过 maxChars 一律返回 null 交给调用方
  assert.equal(foldStructured('{"a":1}', { maxChars: 100 }), null)
  assert.equal(foldStructured(log.repeat(20), { type: 'terminal-log', maxChars: 100 }), null)
  assert.equal(foldStructured(log.repeat(20), { type: null, maxChars: 100 }), null)
  assert.equal(foldStructured(log.repeat(20), { maxChars: 100 }), null)

  // 损坏 JSON / CSV / 任意类型不得抛出异常
  assert.equal(foldStructured('{bad json'.padEnd(200, 'x'), { type: 'json', maxChars: 50 }), null)
  assert.equal(foldStructured('not a diff at all\njust prose\n'.repeat(20), { type: 'git-diff', maxChars: 80 }), null)
  assert.doesNotThrow(() => foldStructured('<div><p>' + 'unclosed text '.repeat(100), { type: 'html', maxChars: 120 }))
})

test('JSON：大对象/大数组保留长度、字段结构、首尾样例，长字符串不爆预算', () => {
  const longString = 'LONG_STRING_'.repeat(800)
  const data = {
    id: 1,
    name: 'root',
    long: longString,
    meta: { version: '1.2.3', nested: { flag: true, level: 2 } },
    tags: ['alpha', 'beta'],
    users: Array.from({ length: 500 }, (_, i) => ({
      id: i,
      name: `User ${i}`,
      email: `user${i}@example.com`,
      bio: `bio ${i} ${'x'.repeat(120)}`,
    })),
  }
  const text = JSON.stringify(data)
  assert.ok(text.length > 20000)
  const maxChars = 900
  const result = foldStructured(text, { type: 'json', maxChars })
  assertFoldContract(result, text, maxChars)
  assert.equal(result.strategy, 'json')
  assert.ok(result.removed > text.length * 0.9, 'large JSON should shrink by more than 90%')
  assert.match(result.text, /顶层: object（6 个字段）/)
  assert.match(result.text, /users: object\[\]（长度 500，元素 4 个字段）/)
  assert.match(result.text, /users\[\]\.id: number/)
  assert.match(result.text, /users\[\]\.email: string/)
  assert.match(result.text, /users\[\]\.bio: string/)
  assert.match(result.text, /meta\.version: string/)
  assert.match(result.text, /meta\.nested\.flag: boolean/)
  assert.match(result.text, /tags: string\[\]（长度 2）/)
  assert.match(result.text, /\[0\]/)
  assert.match(result.text, /\[499\]/)
  assert.ok(result.text.includes('user0@example.com'))
  assert.ok(result.text.includes('user499@example.com'))
  assert.ok(!result.text.includes(longString), 'long strings must be clipped in samples')
  assert.ok(!result.text.includes('normal record dump'))

  // 顶层大数组
  const topArray = Array.from({ length: 1000 }, (_, i) => ({
    id: i,
    kind: i % 2 === 0 ? 'even' : 'odd',
    payload: `payload-${i}-${'y'.repeat(40)}`,
  }))
  const arrayText = JSON.stringify(topArray)
  const arrayResult = foldStructured(arrayText, { type: 'json', maxChars: 700 })
  assertFoldContract(arrayResult, arrayText, 700)
  assert.match(arrayResult.text, /顶层: array（长度 1000，元素 object）/)
  assert.match(arrayResult.text, /\$\[\]\.kind: string/)
  assert.match(arrayResult.text, /长度 1000/)
  assert.match(arrayResult.text, /\[0\]/)
  assert.match(arrayResult.text, /\[999\]/)
  assert.ok(!arrayResult.text.includes('payload-500-' + 'y'.repeat(40)))
})

test('JSON：字段很多/嵌套数组时按预算裁剪，仍保留顶层计数与结构说明', () => {
  const obj = {
    matrix: [
      [1, 2],
      [3, 4, 5],
    ],
    mixed: [1, 'two', null, { a: true }],
    empty: [],
    deep: { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } },
  }
  for (let i = 0; i < 80; i += 1) obj[`field_${i}`] = `value_${i}`
  const text = JSON.stringify(obj)
  const maxChars = 320
  const result = foldStructured(text, { type: 'json', maxChars })
  assertFoldContract(result, text, maxChars)
  assert.match(result.text, /顶层: object（84 个字段）/)
  assert.match(result.text, /结构因预算省略/)
  assert.match(result.text, /matrix: number\[\]\[\]（长度 2）/)
  assert.ok(result.text.length <= maxChars)
  assert.ok(result.text.includes('struct') || result.text.includes('… 其余'))
})

test('foldStructured：marker 估算 removed、最终 removed 精确、无法变短返回 null', () => {
  const text = JSON.stringify({
    items: Array.from({ length: 100 }, (_, i) => ({ id: i, label: `item-${i}`, value: 'v'.repeat(40) })),
  })
  let received = null
  const marker = ({ removed, strategy, detail }) => {
    received = { removed, strategy, detail }
    return `\n[... 已折叠 ${removed} 字符；策略 ${strategy}；全文 /tmp/spill.txt ...]`
  }
  const result = foldStructured(text, { type: 'json', maxChars: 600, marker })
  assertFoldContract(result, text)
  assert.ok(received)
  assert.equal(received.strategy, 'json')
  assert.equal(typeof received.detail, 'string')
  assert.ok(received.detail.length > 0)
  const markerText = marker(received)
  assert.ok(result.text.endsWith(markerText))
  const bodyLen = result.text.length - markerText.length
  assert.equal(received.removed, text.length - bodyLen, 'marker 应收到按 body 估算的 removed')
  assert.equal(result.removed, text.length - result.text.length)
  assert.equal(result.strategy, 'json')
  assert.ok(result.removed < received.removed, '真实 removed 应扣除 marker 长度')
  assert.match(result.text, /\/tmp\/spill\.txt/)

  // 折叠后无法比原文更短时返回 null（marker 过长）
  const tiny = '{"a":"' + 'x'.repeat(60) + '"}'
  assert.equal(foldStructured(tiny, { type: 'json', maxChars: 30, marker: () => 'M'.repeat(200) }), null)
})

test('CSV：引号/转义引号/字段内换行，表头、分隔符、统计与异常行（含原始行号）', () => {
  const lines = ['name,latency,note']
  for (let i = 0; i < 45; i += 1) lines.push(`u${i},${i % 2 === 0 ? 10 : 12},"normal, note ${i}"`)
  lines.push('"uMulti","latency 12","first line\n异常 second line"')
  lines.push('uOutlier,1000,"slow warning: request failed"')
  lines.push('"uErr",11,"contains ""error"" inside quotes"')
  lines.push('"BadRow",onlytwo')
  const text = `${lines.join('\n')}\n`
  assert.ok(text.length > 1000)
  const lineOf = (needle) => text.slice(0, text.indexOf(needle)).split('\n').length
  const multiLine = lineOf('"uMulti"')
  const outlierLine = lineOf('uOutlier,1000')
  const errLine = lineOf('"uErr"')
  const badLine = lineOf('"BadRow"')

  const maxChars = 1000
  const result = foldStructured(text, { type: 'csv', maxChars })
  assertFoldContract(result, text, maxChars)
  assert.equal(result.strategy, 'csv')
  assert.ok(result.removed > text.length * 0.5, 'CSV should shrink substantially')
  assert.ok(result.text.includes('分隔符: 逗号 (,)'))
  assert.ok(result.text.includes('表头(3列): name | latency | note'))
  assert.ok(result.text.includes('维度: 49 行 × 3 列（不含表头；含表头共 50 行）'))
  assert.match(result.text, /列统计（基于 48 行规整数据，共 3 列）/)
  assert.match(result.text, /\[1\] name: 类型=text, 空值=0, 去重=48/)
  assert.match(
    result.text,
    /\[2\] latency: 类型=number, 空值=0, 去重=\d+, min=10, max=1000, 均值=[\d.]+, 离群=1/,
  )
  assert.match(result.text, /\[3\] note: 类型=text, 空值=0, 去重=\d+/)
  assert.ok(result.text.includes('异常行（共 4 条）'))
  assert.ok(result.text.includes(`L${multiLine}-L${multiLine + 1}`), '字段内换行的记录应标注起止行号')
  assert.ok(result.text.includes('关键词(异常)'))
  assert.ok(result.text.includes(`L${outlierLine} `))
  assert.ok(result.text.includes('数值离群(latency=1000)'))
  assert.ok(result.text.includes('关键词(warning)'))
  assert.ok(result.text.includes(`L${errLine} `))
  assert.ok(result.text.includes('关键词(error)'))
  assert.ok(result.text.includes('contains "error" inside quotes'))
  assert.ok(result.text.includes(`L${badLine} `))
  assert.ok(result.text.includes('列数不匹配(期望 3 实得 2)'))
  assert.ok(result.text.includes('BadRow | onlytwo'))
  // 普通行不应被整段输出
  assert.ok(!result.text.includes('normal, note 20'))
  assert.ok(!result.text.includes('u20,10'))
})

test('CSV：自动探测 Tab/分号/竖线，无异常时明确说明，统计列过多时按预算截断', () => {
  const base = ['id,score,label']
  for (let i = 0; i < 40; i += 1) base.push(`${i},${10 + (i % 5)},"label number ${i} with some text"`)
  const commaText = `${base.join('\n')}\n`
  const clean = foldStructured(commaText, { type: 'csv', maxChars: 420 })
  assertFoldContract(clean, commaText, 420)
  assert.ok(clean.text.includes('未发现异常行'))
  assert.match(clean.text, /id: 类型=number, 空值=0, 去重=40, min=0, max=39, 均值=19\.5, 离群=0/)
  assert.match(clean.text, /score: 类型=number/)
  assert.match(clean.text, /label: 类型=text/)
  assert.ok(!clean.text.includes('label number 20 with some text'))

  const tsv = `${base.map((l) => l.replace(/,/g, '\t')).join('\n')}\n`
  const tsvResult = foldStructured(tsv, { type: 'csv', maxChars: 420 })
  assertFoldContract(tsvResult, tsv, 420)
  assert.ok(tsvResult.text.includes('分隔符: 制表符 Tab (\\t)'))
  assert.ok(tsvResult.text.includes('表头(3列): id | score | label'))

  const semi = `${base.map((l) => l.replace(/,/g, ';')).join('\n')}\n`
  const semiResult = foldStructured(semi, { type: 'csv', maxChars: 420 })
  assertFoldContract(semiResult, semi, 420)
  assert.ok(semiResult.text.includes('分隔符: 分号 (;)'))

  const pipes = `${base.map((l) => l.replace(/,/g, '|')).join('\n')}\n`
  const pipeResult = foldStructured(pipes, { type: 'csv', maxChars: 420 })
  assertFoldContract(pipeResult, pipes, 420)
  assert.ok(pipeResult.text.includes('分隔符: 竖线 (|)'))

  // 宽表 + 紧预算：保留表头、异常行与部分列统计，并说明省略列数
  const wideHeader = Array.from({ length: 20 }, (_, i) => `col${i}`).join(',')
  const wideRows = Array.from({ length: 30 }, (_, r) => Array.from({ length: 20 }, (_, c) => r * 20 + c).join(','))
  const wideText = `${[wideHeader, ...wideRows, 'zzzz-malformed-row'].join('\n')}\n`
  const wideResult = foldStructured(wideText, { type: 'csv', maxChars: 420 })
  assertFoldContract(wideResult, wideText, 420)
  assert.ok(wideResult.text.includes('col0') && wideResult.text.includes('col19'))
  assert.ok(wideResult.text.includes('列数不匹配(期望 20 实得 1)'))
  assert.match(wideResult.text, /另有 \d+ 列统计因预算省略/)
  assert.ok(!wideResult.text.includes('row-ordinary'))
})

test('git-diff：多文件（生成物 + 小源码）保留所有路径/统计、源码完整 hunk、生成物裁剪并说明', () => {
  const lockAdds = Array.from({ length: 220 }, (_, i) => `+  "dep-${i}": { "version": "1.0.${i}" },`).join('\n')
  const diff = [
    'diff --git a/src/app.js b/src/app.js',
    'index 1111111..2222222 100644',
    '--- a/src/app.js',
    '+++ b/src/app.js',
    '@@ -1,5 +1,5 @@',
    " import { loadConfig } from './config.js'",
    '-const answer = 41',
    '+const answer = 42',
    ' export function main() {',
    '-  return answer - 1',
    '+  return answer',
    ' }',
    'diff --git a/config.json b/config.json',
    '--- a/config.json',
    '+++ b/config.json',
    '@@ -1,3 +1,3 @@',
    ' {',
    '-  "debug": true',
    '+  "debug": false',
    ' }',
    'diff --git a/package-lock.json b/package-lock.json',
    '--- a/package-lock.json',
    '+++ b/package-lock.json',
    '@@ -1,4 +1,224 @@',
    ' {',
    lockAdds,
    '   "name": "demo",',
    '   "lockfileVersion": 3',
    ' }',
    '',
  ].join('\n')
  assert.ok(diff.length > 8000)
  const maxChars = 1100
  const result = foldStructured(diff, { type: 'git-diff', maxChars })
  assertFoldContract(result, diff, maxChars)
  assert.equal(result.strategy, 'git-diff')
  assert.ok(result.removed > diff.length * 0.8)
  assert.ok(result.text.startsWith('# Git Diff 摘要'))
  assert.match(result.text, /文件 3 个；总变更 \+223\/-3；完整保留 2 个；裁剪 1 个/)
  // 每个文件路径与增删统计都必须保留
  assert.ok(result.text.includes('src/app.js (+2/-2) [完整]'))
  assert.ok(result.text.includes('config.json (+1/-1) [完整]'))
  assert.ok(result.text.includes('package-lock.json (+220/-0) [裁剪:变更行截断]'))
  assert.match(result.text, /裁剪文件: package-lock\.json\(保留 \d+\/220 变更行\)/)
  // 小源码/配置完整保留：上下文、删除行、增加行、hunk 头
  assert.ok(result.text.includes('@@ -1,5 +1,5 @@'))
  assert.ok(result.text.includes(" import { loadConfig } from './config.js'"))
  assert.ok(result.text.includes('-const answer = 41'))
  assert.ok(result.text.includes('+const answer = 42'))
  assert.ok(result.text.includes('-  return answer - 1'))
  assert.ok(result.text.includes('+  return answer'))
  assert.ok(result.text.includes('-  "debug": true'))
  assert.ok(result.text.includes('+  "debug": false'))
  // 生成物裁剪但保留 hunk 头与部分关键差异，并说明裁剪
  assert.ok(result.text.includes('@@ -1,4 +1,224 @@'))
  assert.match(result.text, /\+  "dep-0": \{ "version": "1\.0\.0" \},/)
  assert.ok(result.text.includes('已裁剪：保留'))
  // 非生成文件应排在生成文件之前
  assert.ok(result.text.indexOf('## src/app.js') < result.text.indexOf('## package-lock.json'))
})

test('git-diff：纯 unified diff、紧预算多文件仍保留关键差异与路径统计', () => {
  const longOld = `-${'old long line '.repeat(30)}`
  const longNew = `+${'new long line '.repeat(30)}`
  const plain = [
    '--- old/a.txt\t2024-01-01 00:00:00',
    '+++ new/a.txt\t2024-01-01 00:00:00',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old value',
    '+new value',
    '--- old/b.txt\t2024-01-01 00:00:00',
    '+++ new/b.txt\t2024-01-01 00:00:00',
    '@@ -1,2 +1,2 @@',
    ' same',
    longOld,
    longNew,
    '',
  ].join('\n')
  assert.equal(detectOutputType({ text: plain }), 'git-diff')
  const plainResult = foldStructured(plain, { type: 'git-diff', maxChars: 300 })
  assertFoldContract(plainResult, plain, 300)
  assert.ok(plainResult.text.includes('new/a.txt'))
  assert.ok(plainResult.text.includes('-old value'))
  assert.ok(plainResult.text.includes('+new value'))
  assert.ok(plainResult.text.includes('new/b.txt'))
  assert.ok(plainResult.text.includes('(+1/-1)'))
  assert.match(plainResult.text, /裁剪文件: new\/b\.txt/)

  const mk = (path, n) =>
    [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -1,${n} +1,${n} @@`,
      ...Array.from({ length: n }, (_, i) => `-old${i} ${'x'.repeat(28)}\n+new${i} ${'y'.repeat(28)}`),
      ' context tail',
      '',
    ].join('\n')
  const multi = mk('src/a.js', 30) + mk('package-lock.json', 100) + mk('README.md', 4)
  const tight = foldStructured(multi, { type: 'git-diff', maxChars: 420 })
  assertFoldContract(tight, multi, 420)
  for (const name of ['src/a.js', 'package-lock.json', 'README.md']) assert.ok(tight.text.includes(name), `should retain ${name}`)
  assert.ok(tight.text.includes('(+30/-30)'))
  assert.ok(tight.text.includes('(+100/-100)'))
  assert.ok(tight.text.includes('(+4/-4)'))
  assert.match(tight.text, /裁剪 \d+ 个/)
  assert.match(tight.text, /old0 x+/)
})

const JEST_REPORT = [
  'FAIL src/math.test.js',
  '  ● math › adds numbers',
  '    expect(received).toBe(expected) // Object.is equality',
  '',
  '    Expected: 5',
  '    Received: 4',
  '',
  '      at Object.<anonymous> (src/math.test.js:8:15)',
  '      at Object.<anonymous> (node_modules/jest-circus/build/run.js:12:3)',
  '',
  '  ● math › handles zero',
  '    Error: boom',
  '      at src/math.test.js:12:9',
  '      at node:internal/process/task_queues:95:5',
  'PASS src/other.test.js',
  '  ✓ works (2 ms)',
  '  ✕ fails (1 ms)',
  ...Array.from({ length: 100 }, (_, i) => `  ✓ passes test ${i} (1 ms)`),
  'Test Suites: 1 failed, 1 total',
  'Tests:       2 failed, 1 passed, 3 total',
  'Snapshots:   0 total',
  'Time:        1.234 s',
  'Ran all test suites.',
  '',
].join('\n')

test('test-report（Jest）：保留汇总、全部失败名/错误/断言差异/关键堆栈，淘汰通过明细', () => {
  assert.equal(detectOutputType({ toolName: 'bash', text: JEST_REPORT }), 'test-report')
  const maxChars = 800
  const result = foldStructured(JEST_REPORT, { maxChars })
  assertFoldContract(result, JEST_REPORT, maxChars)
  assert.equal(result.strategy, 'test-report')
  // 汇总行
  assert.ok(result.text.includes('Test Suites: 1 failed, 1 total'))
  assert.ok(result.text.includes('Tests:       2 failed, 1 passed, 3 total'))
  assert.ok(result.text.includes('Snapshots:   0 total'))
  assert.ok(result.text.includes('Time:        1.234 s'))
  assert.ok(result.text.includes('Ran all test suites.'))
  // 失败名、错误消息、断言差异
  assert.ok(result.text.includes('● math › adds numbers'))
  assert.ok(result.text.includes('● math › handles zero'))
  assert.ok(result.text.includes('Expected: 5'))
  assert.ok(result.text.includes('Received: 4'))
  assert.ok(result.text.includes('Error: boom'))
  // 关键堆栈帧（应用代码优先，node_modules/node:internal 被淘汰）
  assert.ok(result.text.includes('at Object.<anonymous> (src/math.test.js:8:15)'))
  assert.ok(result.text.includes('at src/math.test.js:12:9'))
  assert.ok(!result.text.includes('node_modules/jest-circus'))
  assert.ok(!result.text.includes('node:internal'))
  // 通过明细与通过符号被淘汰
  assert.ok(!result.text.includes('✓'))
  assert.ok(!result.text.includes('works'))
  assert.ok(!result.text.includes('passes test 0'))
  assert.ok(!result.text.includes('passes test 50'))
  assert.ok(result.removed > JEST_REPORT.length * 0.7)
})

test('test-report（pytest）：保留失败名、错误/断言/位置与汇总，通过进度被删', () => {
  const fixtureDump = Array.from({ length: 40 }, (_, i) => `fixture_${i} = <LargeObject ${i}>`).join('\n')
  const report = [
    '============================= test session starts ==============================',
    'platform linux -- Python 3.11.4, pytest-8.0.0, pluggy-1.5.0',
    'rootdir: /repo',
    'collected 5 items',
    '',
    'tests/test_api.py ..F..                                              [100%]',
    ...Array.from({ length: 30 }, (_, i) => `tests/test_extra.py::test_extra_${i} PASSED`),
    '',
    '=================================== FAILURES ===================================',
    '_________________________________ test_login _________________________________',
    fixtureDump,
    '    def test_login():',
    '        resp = client.post("/login", json={"user": "a"})',
    '>       assert resp.status_code == 200',
    'E       assert 401 == 200',
    '',
    'tests/test_api.py:12: AssertionError',
    '_________________________________ test_signup _________________________________',
    '    def test_signup():',
    '>       data = resp.json()["token"]',
    'E       KeyError: \'token\'',
    'tests/test_api.py:21: KeyError',
    '=========================== short test summary info ============================',
    'FAILED tests/test_api.py::test_login - assert 401 == 200',
    'FAILED tests/test_api.py::test_signup - KeyError: \'token\'',
    '========================= 2 failed, 3 passed in 0.12s =========================',
    'tail padding ' + 'x'.repeat(120),
    '',
  ].join('\n')
  const maxChars = 1000
  const result = foldStructured(report, { maxChars })
  assertFoldContract(result, report, maxChars)
  assert.equal(result.strategy, 'test-report')
  assert.ok(result.text.includes('FAILED tests/test_api.py::test_login - assert 401 == 200'))
  assert.ok(result.text.includes('FAILED tests/test_api.py::test_signup - KeyError: \'token\''))
  assert.ok(result.text.includes('2 failed, 3 passed in 0.12s'))
  assert.ok(result.text.includes('FAIL test_login'))
  assert.ok(result.text.includes('FAIL test_signup'))
  assert.match(result.text, /E\s+assert 401 == 200/)
  assert.ok(result.text.includes('KeyError: \'token\''))
  assert.ok(result.text.includes('assert resp.status_code == 200'))
  assert.ok(result.text.includes('tests/test_api.py:12: AssertionError'))
  assert.ok(result.text.includes('tests/test_api.py:21: KeyError'))
  assert.ok(!result.text.includes('..F..'))
  assert.ok(!result.text.includes('test_extra_10'))
  assert.ok(!result.text.includes('fixture_30'))
  assert.ok(result.removed > report.length * 0.5)
})

test('test-report：识别 Go / Cargo / TAP 失败，保留失败与错误并丢弃通过明细', () => {
  const go = [
    '=== RUN   TestAdd',
    '--- PASS: TestAdd (0.00s)',
    '=== RUN   TestSub',
    '--- FAIL: TestSub (0.00s)',
    '    math_test.go:21: got 3, want 4',
    '=== RUN   TestMul',
    '--- PASS: TestMul (0.00s)',
    'FAIL\texample.com/math\t0.003s',
    'ok  \texample.com/other\t0.001s',
    'FAIL',
    ...Array.from({ length: 50 }, (_, i) => `ok  \texample.com/pkg${i}\t0.001s`),
    '',
  ].join('\n')
  const goResult = foldStructured(go, { maxChars: 360 })
  assertFoldContract(goResult, go, 360)
  assert.ok(goResult.text.includes('--- FAIL: TestSub (0.00s)'))
  assert.ok(goResult.text.includes('math_test.go:21: got 3, want 4'))
  assert.ok(goResult.text.includes('FAIL\texample.com/math'))
  assert.ok(!goResult.text.includes('--- PASS: TestAdd'))
  assert.ok(!goResult.text.includes('TestMul'))
  assert.ok(!goResult.text.includes('pkg10'))

  const cargo = [
    'running 3 tests',
    'test tests::adds ... ok',
    'test tests::subtract ... FAILED',
    'test tests::multiplies ... ok',
    '',
    'failures:',
    '',
    '---- tests::subtract stdout ----',
    "thread 'tests::subtract' panicked at src/lib.rs:20:9:",
    'assertion `left == right` failed',
    '  left: 5',
    ' right: 4',
    'note: run with `RUST_BACKTRACE=1` environment variable to display a backtrace',
    '',
    'failures:',
    '    tests::subtract',
    '',
    'test result: FAILED. 2 passed; 1 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s',
    ...Array.from({ length: 60 }, (_, i) => `test tests::pass_${i} ... ok`),
    '',
  ].join('\n')
  const cargoResult = foldStructured(cargo, { maxChars: 520 })
  assertFoldContract(cargoResult, cargo, 520)
  assert.ok(cargoResult.text.includes('FAIL tests::subtract'))
  assert.ok(cargoResult.text.includes("thread 'tests::subtract' panicked at src/lib.rs:20:9:"))
  assert.ok(cargoResult.text.includes('assertion `left == right` failed'))
  assert.ok(cargoResult.text.includes('left: 5'))
  assert.ok(cargoResult.text.includes('right: 4'))
  assert.ok(cargoResult.text.includes('test result: FAILED. 2 passed; 1 failed'))
  assert.ok(!cargoResult.text.includes('tests::adds ... ok'))
  assert.ok(!cargoResult.text.includes('tests::pass_10 ... ok'))

  const tap = [
    'TAP version 13',
    '1..4',
    'ok 1 - adds numbers',
    'not ok 2 - divides numbers',
    '  ---',
    "  message: 'expected 2 got 4'",
    '  severity: fail',
    '  ...',
    'ok 3 - handles null',
    'not ok 4 - rejects zero',
    '  ---',
    "  message: 'missing error'",
    '  ...',
    '# tests 4',
    '# pass 2',
    '# fail 2',
    ...Array.from({ length: 40 }, (_, i) => `# log noise ${i} ${'z'.repeat(20)}`),
    '',
  ].join('\n')
  const tapResult = foldStructured(tap, { maxChars: 420 })
  assertFoldContract(tapResult, tap, 420)
  assert.ok(tapResult.text.includes('not ok 2 - divides numbers'))
  assert.ok(tapResult.text.includes('not ok 4 - rejects zero'))
  assert.ok(tapResult.text.includes("message: 'expected 2 got 4'"))
  assert.ok(tapResult.text.includes("message: 'missing error'"))
  assert.ok(tapResult.text.includes('# tests 4') && tapResult.text.includes('# fail 2'))
  assert.ok(!tapResult.text.includes('ok 1 - adds numbers'))
  assert.ok(!tapResult.text.includes('ok 3 - handles null'))
})

test('HTML：保留 title/标题/地标/表单/脚本样式/图片/链接与缩进 DOM 轮廓，忽略 script/style 正文', () => {
  const secretJs = 'window.__SECRET__="do-not-print";'
  const secretCss = '.cls{color:red}'
  const html = [
    '<!doctype html><html><head>',
    '<title>Demo &amp; Dashboard</title>',
    '<link rel="stylesheet" href="/style.css">',
    '<script src="/app.js"></script>',
    `<script>${secretJs}${'var a=1;'.repeat(100)}</script>`,
    `<style>${secretCss.repeat(80)}</style>`,
    '</head><body>',
    '<header><h1>Welcome Dashboard</h1><nav><a href="/">Home</a><a href="/docs">Docs</a><a href="/about">About</a></nav></header>',
    '<main><section id="hero"><h2>Sign in</h2><h4>Details</h4>',
    `<p>${'long paragraph text '.repeat(80)}</p>`,
    '<form name="login" action="/login" method="post"><input name="user" type="text"><input name="pass" type="password"><button type="submit">Sign up</button></form>',
    '<img alt="Logo" src="/logo.png">',
    `<ul>${Array.from({ length: 20 }, (_, i) => `<li>Item ${i}</li>`).join('')}</ul>`,
    `<article><aside><dialog open>Dialog</dialog><table><tr><th>Name</th><td>Alice</td></tr></table></aside></article>`,
    `<div>${'<div>'.repeat(10)}<span>deep node</span>${'</div>'.repeat(10)}</div>`,
    '</section></main><footer>Footer</footer></body></html>',
    '',
  ].join('\n')
  assert.ok(html.length > 2500)
  assert.equal(detectOutputType({ toolName: 'read', text: html }), 'html')
  const maxChars = 1600
  const result = foldStructured(html, { maxChars })
  assertFoldContract(result, html, maxChars)
  assert.equal(result.strategy, 'html')
  assert.ok(result.removed > html.length * 0.5)
  // title / 标题
  assert.ok(result.text.includes('title: Demo & Dashboard'))
  assert.ok(result.text.includes('h1 "Welcome Dashboard"'))
  assert.ok(result.text.includes('h2 "Sign in"'))
  assert.ok(result.text.includes('h4 "Details"'))
  // 地标
  assert.match(result.text, /地标（共 \d+ 个）:/)
  for (const landmark of ['header', 'nav', 'main', 'section#hero', 'article', 'aside', 'dialog', 'table', 'footer']) {
    assert.ok(result.text.includes(landmark), `landmark ${landmark} should be present`)
  }
  // forms name/action/input name/type
  assert.ok(result.text.includes('form name="login" action="/login" method="post"'))
  assert.ok(result.text.includes('input name="user" type="text"'))
  assert.ok(result.text.includes('input name="pass" type="password"'))
  assert.ok(result.text.includes('button name="(无)" type="submit" "Sign up"'))
  // scripts/styles
  assert.ok(result.text.includes('script src="/app.js"'))
  assert.ok(result.text.includes('script (内联，内容已忽略)'))
  assert.ok(result.text.includes('link rel="stylesheet" href="/style.css"'))
  assert.ok(result.text.includes('style (内联，内容已忽略)'))
  assert.ok(!result.text.includes(secretJs))
  assert.ok(!result.text.includes('do-not-print'))
  assert.ok(!result.text.includes(secretCss))
  // img / a
  assert.ok(result.text.includes('img alt="Logo" src="/logo.png"'))
  assert.ok(result.text.includes('"Home" -> /'))
  assert.ok(result.text.includes('"Docs" -> /docs'))
  assert.ok(result.text.includes('"About" -> /about'))
  // DOM 轮廓：缩进、重复兄弟与深度省略标注
  assert.ok(result.text.includes('DOM 轮廓（深度上限 6，同类兄弟上限 4）:'))
  assert.ok(result.text.includes('\nhtml\n  head\n'))
  assert.ok(result.text.includes('… 省略 16 个重复的 <li> 兄弟'))
  assert.ok(/省略 \d+ 个更深层节点（超过深度 6）/.test(result.text))
  assert.ok(result.text.includes('form name="login"'))
  assert.ok(result.text.includes('deep node') === false, 'deep nodes beyond depth limit should be omitted')
})

test('HTML：无 html/body 的片段可折叠；破损 HTML 安全返回', () => {
  const fragment = `<div class="card"><h3>${'A'.repeat(300)}</h3><form name="search" action="/search"><input name="q" type="search"></form><ul>${'<li>x</li>'.repeat(15)}</ul><p>${'lorem ipsum '.repeat(100)}</p></div>`
  assert.equal(detectOutputType({ toolName: 'read', text: fragment }), 'html')
  const maxChars = 800
  const result = foldStructured(fragment, { maxChars })
  assertFoldContract(result, fragment, maxChars)
  assert.equal(result.strategy, 'html')
  assert.ok(result.text.includes('form name="search" action="/search"'))
  assert.ok(result.text.includes('input name="q" type="search"'))
  assert.ok(result.text.includes('h3 "AAAA'))
  assert.ok(result.text.includes('\ndiv.card\n'))
  assert.ok(!result.text.includes('lorem ipsum '.repeat(50)))
  assert.ok(result.text.includes('省略'))

  const broken = `<div><p>${'unclosed text '.repeat(300)}`
  let brokenResult
  assert.doesNotThrow(() => {
    brokenResult = foldStructured(broken, { type: 'html', maxChars: 160 })
  })
  if (brokenResult) assertFoldContract(brokenResult, broken, 160)
})

test('source：保留导入、顶层声明签名与相关代码/异常线索（含行号），普通行不逐行输出', () => {
  const src = [
    "import { readFile, writeFile } from 'node:fs/promises'",
    "import path from 'node:path'",
    'import {',
    '  createServer,',
    '  listen,',
    "} from './server.js'",
    "const fs = require('fs')",
    '#include <stdio.h>',
    'from os import path as ospath',
    'use std::collections::HashMap;',
    '',
    'export interface Config {',
    '  port: number',
    '  debug?: boolean',
    '}',
    '',
    'export const MAX_RETRIES = 5',
    'const DEFAULT_TIMEOUT_MS = 30_000',
    'export const helper = async (value) => {',
    '  // TODO: retry on transient failures',
    "  if (!value) throw new Error('value is required')",
    '  return value',
    '}',
    '',
    'export default class Service {',
    '  constructor(config) {',
    '    this.config = config',
    '  }',
    '  async start() {',
    '    try {',
    '      await listen(this.config.port)',
    '    } catch (error) {',
    "      console.error('failed to start', error)",
    '      throw error',
    '    }',
    '  }',
    '}',
    ...Array.from({ length: 120 }, (_, i) => `const filler_${i} = ${i} // ordinary line ${i}`),
    '',
  ].join('\n')
  const maxChars = 1200
  const result = foldStructured(src, { type: 'source', maxChars })
  assertFoldContract(result, src, maxChars)
  assert.equal(result.strategy, 'source')
  assert.ok(result.removed > src.length * 0.7)
  assert.match(result.text, /## 导入（7 条）/)
  assert.ok(result.text.includes("L1: import { readFile, writeFile } from 'node:fs/promises'"))
  assert.ok(result.text.includes("L3: import { createServer, listen, } from './server.js'"))
  assert.ok(result.text.includes("L7: const fs = require('fs')"))
  assert.ok(result.text.includes('L8: #include <stdio.h>'))
  assert.ok(result.text.includes('L9: from os import path as ospath'))
  assert.ok(result.text.includes('L10: use std::collections::HashMap;'))
  assert.match(result.text, /## 声明签名（5 个）/)
  assert.ok(result.text.includes('L12: export interface Config {'))
  assert.ok(result.text.includes('L17: export const MAX_RETRIES = 5'))
  assert.ok(result.text.includes('L18: const DEFAULT_TIMEOUT_MS = 30_000'))
  assert.ok(result.text.includes('L19: export const helper = async (value) => {'))
  assert.ok(result.text.includes('L25: export default class Service {'))
  assert.match(result.text, /## 相关代码\/异常线索（\d+ 处）/)
  assert.ok(result.text.includes('L20: // TODO: retry on transient failures'))
  assert.ok(result.text.includes("throw new Error('value is required')"))
  assert.ok(result.text.includes("console.error('failed to start', error)"))
  assert.ok(result.text.includes('* L17: export const MAX_RETRIES = 5'))
  assert.ok(!result.text.includes('ordinary line 60'))
  assert.ok(!result.text.includes('filler_60'))

  // 没有导入/声明/线索时仍安全输出三段结构
  const plain = `${'// just an ordinary comment line\n'.repeat(100)}`
  const plainResult = foldStructured(plain, { type: 'source', maxChars: 150 })
  assert.ok(plainResult)
  assert.ok(plainResult.text.includes('未检测到导入语句'))
  assert.ok(plainResult.text.includes('未检测到顶层声明签名'))
  assert.ok(plainResult.text.includes('未发现'))
})

test('source：预算充足时预览保留头尾真实代码片段，而不只是声明大纲', () => {
  const src = [
    "import { readFile } from 'node:fs/promises'",
    'export function computeTotal(items) {',
    '  let total = 0',
    '  for (const item of items) total += item.price * item.qty',
    '  return total',
    '}',
    ...Array.from({ length: 200 }, (_, i) => `const filler_${i} = ${i} // ordinary line ${i}`),
    'export function tailHelper() {',
    '  return 42',
    '}',
  ].join('\n')
  const maxChars = 3000
  const result = foldStructured(src, { type: 'source', maxChars })
  assertFoldContract(result, src, maxChars)
  assert.equal(result.strategy, 'source')
  assert.match(result.text, /## 关键代码片段（头尾原文）/)
  assert.ok(result.text.includes('L2: export function computeTotal(items) {'))
  assert.ok(result.text.includes('L4:   for (const item of items) total += item.price * item.qty'))
  assert.ok(result.text.includes('L207: export function tailHelper() {'))
  assert.ok(!result.text.includes('ordinary line 100'))
  assert.match(result.text, /## 导入（1 条）/)
  assert.match(result.text, /## 声明签名/)
})

test('terminal-log：保留首尾、错误/警告及邻近上下文，折叠重复日志并保留原始行号与落盘 marker', () => {
  const lines = [
    '2026-01-01 10:00:00 INFO boot service=api',
    '2026-01-01 10:00:00 INFO loading configuration',
    '2026-01-01 10:00:01 INFO database pool size=10',
    '2026-01-01 10:00:02 INFO worker started',
    '2026-01-01 10:00:05 INFO preparing request',
    '2026-01-01 10:00:06 ERROR database connection refused',
    '    at connect (/srv/app/src/db.js:42:5)',
    '    at async openPool (/srv/app/src/pool.js:18:3)',
    '2026-01-01 10:00:07 WARN retrying after timeout',
    '2026-01-01 10:00:08 警告: 缓存空间接近上限',
    '2026-01-01 10:00:09 INFO request id=req-0 elapsed=0ms status=ok',
  ]
  for (let i = 1; i < 60; i += 1) {
    lines.push(`2026-01-01 10:00:${String(10 + (i % 40)).padStart(2, '0')} INFO request id=req-${i} elapsed=${i}ms status=ok`)
  }
  lines.push('2026-01-01 10:01:00 ERROR cache write failed for key=session-77')
  lines.push('2026-01-01 10:01:01 INFO ordinary middle line should not all be shown 1')
  lines.push('2026-01-01 10:01:02 INFO ordinary middle line should not all be shown 2')
  lines.push('2026-01-01 10:01:03 INFO ordinary middle line should not all be shown 3')
  lines.push('2026-01-01 10:01:04 INFO graceful shutdown complete')
  lines.push('2026-01-01 10:01:05 INFO process exited')
  const original = lines.join('\n')
  const marker = () => '\n\n[... spill: /tmp/original-terminal.log ...]\n\n'
  const maxChars = 2200
  const result = foldStructured(original, {
    type: 'terminal-log', maxChars, headLines: 5, tailLines: 4, maxErrorLines: 20, marker,
  })
  assertFoldContract(result, original, maxChars)
  assert.equal(result.strategy, 'terminal-log')
  assert.ok(result.removed > original.length * 0.4)
  assert.ok(result.text.endsWith(marker()))
  assert.ok(result.text.includes('原始: 76 行'))
  assert.ok(result.text.includes('错误 2 条、警告 2 条'))
  assert.ok(result.text.includes('## 错误 / 警告及上下文'))
  const lineNo = (needle) => lines.findIndex((line) => line.includes(needle)) + 1
  assert.ok(result.text.includes(`L${lineNo('database connection refused')} [错误]: 2026-01-01 10:00:06 ERROR database connection refused`))
  assert.ok(result.text.includes(`L${lineNo('preparing request')} [上下文]`))
  assert.ok(result.text.includes(`L${lineNo('/srv/app/src/db.js:42:5')} [上下文]`))
  assert.ok(result.text.includes(`L${lineNo('/srv/app/src/pool.js:18:3')} [上下文]`))
  assert.ok(result.text.includes('WARN retrying after timeout'))
  assert.ok(result.text.includes('警告: 缓存空间接近上限'))
  assert.ok(result.text.includes(`L${lineNo('cache write failed for key=session-77')} [错误]`))
  assert.ok(result.text.includes('## 日志首部'))
  assert.ok(result.text.includes('INFO boot service=api'))
  assert.ok(result.text.includes('## 日志尾部'))
  assert.ok(result.text.includes('INFO graceful shutdown complete'))
  assert.ok(result.text.includes('INFO process exited'))
  assert.ok(result.text.includes('## 重复日志模式'))
  assert.match(result.text, /×60（L11-L70）: .*INFO request id=req-0 elapsed=0ms status=ok/)
  assert.ok(!result.text.includes('req-30'), '中间重复日志不应逐行进入上下文')

  // 超长日志：严格受预算约束，仍保留错误与首尾。
  const huge = [
    ...Array.from({ length: 2500 }, (_, i) => `2026-02-01 12:00:00 INFO heartbeat id=${i} payload=${'x'.repeat(70)}`),
    '2026-02-01 12:00:01 ERROR fatal disk full',
    '2026-02-01 12:00:02 INFO final line',
  ]
  const hugeText = huge.join('\n')
  const hugeResult = foldStructured(hugeText, {
    type: 'terminal-log', maxChars: 1800, headLines: 10, tailLines: 5, maxErrorLines: 10,
  })
  assertFoldContract(hugeResult, hugeText, 1800)
  assert.ok(hugeResult.text.includes('fatal disk full'))
  assert.ok(hugeResult.text.includes(`L${huge.length} [上下文]: 2026-02-01 12:00:02 INFO final line`) ||
    hugeResult.text.includes('INFO final line'))
  assert.match(hugeResult.text, /×2500/)

  // 空输入、极短输入与不合法预算不能抛错。
  assert.equal(foldStructured('', { type: 'terminal-log', maxChars: 10 }), null)
  assert.equal(foldStructured('a\nb', { type: 'terminal-log', maxChars: 10 }), null)
  assert.doesNotThrow(() => foldStructured(original, { type: 'terminal-log', maxChars: 100, marker }))
})
