import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-features-'))
const project = await mkdtemp(join(tmpdir(), 'frugal-project-'))
process.env.DSH_HOME = home

// Pre-seed a v1 stats file before the plugin loads, to verify migration in a
// real Host API request (v1 only stored saved chars as `chars`).
const legacyNow = new Date().toISOString()
await writeFile(join(home, 'frugal-stats.json'), JSON.stringify({
  version: 1,
  updatedAt: legacyNow,
  totals: { folds: 3, dedupes: 1, chars: 1200 },
  sessions: [['legacy-session', { folds: 3, dedupes: 1, chars: 1200 }]],
}))

const { apply } = await import('../index.js')

const routes = new Map()
const tools = new Map()
const commands = new Map()
const captured = { saved: null }
const hosts = []

function makeHost(config = {}) {
  const listeners = new Map()
  const cleanups = []
  let sectionDef
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) {
      const result = factory()
      if (typeof result === 'function') cleanups.push(result)
      return result
    },
    on(name, fn) { listeners.set(name, fn); return () => {} },
    get(name) {
      if (name === 'configEditor') return { edit: async (_entry, change) => { captured.saved = change({}, {}) } }
      return undefined
    },
    systemPrompt: { section(def) { sectionDef = def; return () => {} } },
    commands: { register(definition) { commands.set(definition.name, definition); return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
  }
  apply(ctx, config)
  const entry = {
    cleanups,
    section: () => sectionDef,
    tool: (name) => tools.get(name),
    command: (name) => commands.get(name),
    preStep: (payload) => listeners.get('agent/pre-step')(payload, async () => ({ kind: 'enter' })),
    post: (exec, result) => listeners.get('tools/post-execute')(exec, result, async () => ({ kind: 'accept' })),
    event: (session, event) => listeners.get('session/event')?.(session, event),
  }
  hosts.push(entry)
  return entry
}

function fakeRes() {
  const res = { code: 0, body: '' }
  res.writeHead = (code) => { res.code = code }
  res.end = (text) => { res.body = text }
  return res
}

async function get(path) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = path
  req.headers = { host: '127.0.0.1:1' }
  const res = fakeRes()
  await routes.get('/frugal').handler(req, res)
  return { code: res.code, json: JSON.parse(res.body) }
}

const exec = (agentId, callId = 'c1', name = 'pwsh', extra = {}) => ({
  name, callId, agent: { id: agentId, session: { id: agentId } }, ...extra,
})
const result = (text) => ({ isError: false, content: [{ type: 'text', text }] })
const errorResult = (text) => ({ isError: true, content: [{ type: 'text', text }] })

test('v1 savings stats migrate into v2 API without losing legacy savings', async () => {
  makeHost({})
  const got = await get('/frugal/api')
  assert.equal(got.code, 200)
  assert.ok(got.json.stats.folds >= 3)
  assert.ok(got.json.stats.dedupes >= 1)
  assert.ok(got.json.stats.savedChars >= 1200)
  assert.equal(got.json.stats.chars, got.json.stats.savedChars)
  assert.equal(got.json.stats.originalChars, got.json.stats.savedChars)
  assert.equal(got.json.stats.finalChars, 0)
  assert.equal(got.json.stats.tokensSaved, Math.round(got.json.stats.savedChars / 3))
  assert.ok(got.json.stats.sessions.some((item) => item.id === 'legacy-session'))
  assert.equal(got.json.settings.pricing, undefined)
})

test('project_context tool exposes the first-visit, dependents, remember and invalidation workflow', async () => {
  await mkdir(join(project, 'src', 'lib'), { recursive: true })
  await mkdir(join(project, 'src', 'components'), { recursive: true })
  await mkdir(join(project, 'node_modules', 'ignored'), { recursive: true })
  await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'demo-project', version: '1.0.0', scripts: { test: 'node --test' }, dependencies: { react: '^19.0.0' } }))
  await writeFile(join(project, 'src', 'index.js'), "import { add } from './lib/math.js'\nimport Button from './components/Button.jsx'\nexport function main() { return Button(add(1, 2)) }\n")
  await writeFile(join(project, 'src', 'lib', 'math.js'), 'export function add(a, b) { return a + b }\nexport const ONE = 1\n')
  await writeFile(join(project, 'src', 'components', 'Button.jsx'), "import { add } from '../lib/math.js'\nexport default function Button(value) { return add(value, 1) }\n")
  await writeFile(join(project, 'node_modules', 'ignored', 'index.js'), 'export const ignored = true\n')
  const h = makeHost({ project: { enabled: true, maxFiles: 1000, maxFileBytes: 262144, maxDepth: 8 } })
  const tool = h.tool('project_context')
  assert.ok(tool)
  const ctx = { host: { cwd: project }, agent: { id: 'p-agent', session: { id: 'p-agent' } } }
  const first = await tool.execute({ action: 'get' }, ctx)
  assert.equal(first.firstVisit, true)
  assert.ok(first.outline.includes('demo-project'))
  assert.ok(first.outline.includes('src/index.js'))
  assert.ok(first.outline.includes('src/lib/math.js'))
  assert.ok(!first.outline.includes('node_modules'))
  assert.ok(first.message.includes('首次索引'))
  assert.ok(first.stats.activeNotes === 0)

  const deps = await tool.execute({ action: 'dependents', files: ['src/lib/math.js'] }, ctx)
  assert.ok(deps.direct.includes('src/index.js'))
  assert.ok(deps.direct.includes('src/components/Button.jsx'))
  assert.ok(deps.message.includes('src/index.js'))

  const remembered = await tool.execute({ action: 'remember', files: ['src/index.js'], text: '入口依赖数学库 add 与 Button 组件' }, ctx)
  assert.ok(remembered.note.id)
  assert.equal(remembered.notes.length, 1)
  const again = await tool.execute({ action: 'get' }, ctx)
  assert.equal(again.firstVisit, false)
  assert.equal(again.notes.length, 1)
  assert.equal(again.invalidated.length, 0)

  await writeFile(join(project, 'src', 'lib', 'math.js'), 'export function add(a, b) { return Number(a) + Number(b) }\n')
  const afterChange = await tool.execute({ action: 'get' }, ctx)
  assert.equal(afterChange.refreshed, true)
  assert.ok(afterChange.changed.modified.includes('src/lib/math.js'))
  assert.equal(afterChange.notes.length, 0)
  assert.equal(afterChange.staleNotes, 1)
  assert.ok(afterChange.invalidated.some((note) => note.text.includes('入口依赖数学库')))
  assert.ok(afterChange.message.includes('失效'))
})

test('adaptive mode folds simple Q&A earlier but keeps debug output intact and disables its dedupe', async () => {
  const h = makeHost({
    mode: 'adaptive',
    ingress: { enabled: false },
    folding: { enabled: true, structured: true, maxToolChars: 12000, headLines: 40, tailLines: 16, maxErrorLines: 30, exemptTools: [] },
    dedupe: { enabled: true, windowSec: 90 },
  })
  const simpleQuestion = '一句话说明什么是缓存'
  await h.preStep({ agent: { id: 'ad' }, messages: [{ role: 'user', content: [{ type: 'text', text: simpleQuestion }] }] })
  const simpleOutput = Array.from({ length: 70 }, (_, i) => `INFO step ${i} ` + 'x'.repeat(85)).join('\n')
  assert.ok(simpleOutput.length > 4000 && simpleOutput.length < 12000)
  const folded = await h.post(exec('ad', 'simple-1'), result(simpleOutput))
  assert.ok(folded.content)
  assert.ok(folded.content[0].text.includes('已折叠'))
  assert.ok(folded.content[0].text.length < simpleOutput.length)

  await h.preStep({ agent: { id: 'ad' }, messages: [{ role: 'user', content: [{ type: 'text', text: '修复服务报错，保留完整错误证据' }] }] })
  const debugOutput = Array.from({ length: 100 }, (_, i) => `DEBUG frame ${i} ` + 'y'.repeat(85)).join('\n')
  assert.ok(debugOutput.length > 8000 && debugOutput.length < 30000)
  const a = await h.post(exec('ad', 'debug-1'), result(debugOutput))
  const b = await h.post(exec('ad', 'debug-2'), result(debugOutput))
  assert.equal(a.content, undefined, 'debug threshold is 30000; a 9–10k output must not be folded')
  assert.equal(b.content, undefined, 'adaptive debug must disable dedupe')
})

test('adaptive uses only the newest user request and falls back to the conservative general policy', async () => {
  const h = makeHost({
    mode: 'adaptive',
    ingress: { enabled: false },
    folding: { enabled: true, structured: true, maxToolChars: 12000, headLines: 40, tailLines: 16, maxErrorLines: 30, exemptTools: [] },
    dedupe: { enabled: true, windowSec: 90 },
  })
  const fallbackOutput = Array.from({ length: 110 }, (_, i) => `INFO step ${i} ` + 'x'.repeat(120)).join('\n')
  assert.ok(fallbackOutput.length > 12000 && fallbackOutput.length < 20000, `unexpected output length ${fallbackOutput.length}`)

  // 模拟包含旧任务和最新任务的完整/批量消息，并附带一个无文本的工具结果消息。
  await h.preStep({
    agent: { id: 'ad-latest' },
    messages: [
      { role: 'user', content: '修复服务报错，保留完整错误证据' },
      { role: 'user', content: [{ type: 'text', text: '把登录页面按钮改成蓝色' }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 't1', content: 'ERROR: stale output' }] },
    ],
  })
  const webOutput = fallbackOutput.slice(0, 15000)
  const web = await h.post(
    exec('ad-latest', 'latest-1', 'edit', { arguments: { path: 'src/Login.tsx' } }),
    result(webOutput),
  )
  assert.ok(web.content, 'latest web-edit task must use the 12000 threshold instead of an older debug task')
  assert.ok(web.content[0].text.length < webOutput.length)
  assert.match(web.content[0].text, /已折叠/)

  // 用户切换到无文本的新请求（例如仅发图片）时，旧任务线索不能继续生效。
  await h.preStep({
    agent: { id: 'ad-latest' },
    messages: [
      { role: 'user', content: '把登录页面按钮改成蓝色' },
      { role: 'user', content: [{ type: 'image', source: 'data:image/png;base64,AA==' }] },
    ],
  })
  const cleared = await h.post(
    exec('ad-latest', 'latest-2', 'edit', { arguments: { path: 'src/inventory.py' } }),
    result(fallbackOutput),
  )
  assert.equal(cleared.content, undefined, 'a textless user turn must clear stale hints and use the conservative general policy')

  // 无法确定任务类型时使用 general（保守）：阈值 20000、关去重。
  await h.preStep({
    agent: { id: 'ad-general' },
    messages: [{ role: 'user', content: [{ type: 'text', text: '优化库存计算逻辑' }, { type: 'text', text: '保持现有接口兼容' }] }],
  })
  const args = { arguments: { path: 'src/inventory.py' } }
  const first = await h.post(exec('ad-general', 'general-1', 'edit', args), result(fallbackOutput))
  assert.equal(first.content, undefined, 'ambiguous task must not use the 12000 web-edit threshold')
  const second = await h.post(exec('ad-general', 'general-2', 'edit', args), result(fallbackOutput))
  assert.equal(second.content, undefined, 'general conservative policy must disable dedupe even when configured on')
})

test('adaptive keeps git diffs conservative and treats failed simple tasks as debug evidence', async () => {
  const h = makeHost({
    mode: 'adaptive',
    ingress: { enabled: false },
    folding: { enabled: true, structured: true, maxToolChars: 12000, headLines: 40, tailLines: 16, maxErrorLines: 30, exemptTools: [] },
    dedupe: { enabled: true, windowSec: 90 },
  })
  const diff = ['diff --git a/src/calc.js b/src/calc.js', '--- a/src/calc.js', '+++ b/src/calc.js', '@@ -1,180 +1,180 @@']
  for (let i = 0; i < 180; i += 1) {
    diff.push(`-const oldValue${i} = compute(${i}, "${'a'.repeat(26)}")`)
    diff.push(`+const newValue${i} = compute(${i}, "${'b'.repeat(26)}")`)
  }
  const gitDiff = diff.join('\n')
  assert.ok(gitDiff.length > 20000 && gitDiff.length < 30000, `unexpected diff length ${gitDiff.length}`)
  await h.preStep({ agent: { id: 'ad-git' }, messages: [{ role: 'user', content: '重构后查看差异' }] })
  const gitOut = await h.post(
    exec('ad-git', 'git-1', 'pwsh', { arguments: { command: 'git diff' } }),
    result(gitDiff),
  )
  assert.equal(gitOut.content, undefined, 'git diff output must use the conservative git profile')

  await h.preStep({ agent: { id: 'ad-error' }, messages: [{ role: 'user', content: '一句话说明什么是缓存' }] })
  const errText = Array.from({ length: 90 }, (_, i) =>
    i === 45 ? 'ERROR: database connection refused' : `[INFO] step ${i} ` + 'z'.repeat(80)).join('\n')
  assert.ok(errText.length > 4000 && errText.length < 30000, `unexpected error length ${errText.length}`)
  const errOut = await h.post(
    exec('ad-error', 'err-1', 'pwsh', { arguments: { command: 'curl localhost' } }),
    errorResult(errText),
  )
  assert.equal(errOut.content, undefined, 'an isError result must be classified as debug and keep the 30000 threshold')
})

test('adaptive mode can be selected for a session and reports strategy-driven controls', async () => {
  const h = makeHost({
    mode: 'lean',
    folding: { enabled: true, structured: true, maxToolChars: 12000, headLines: 40, tailLines: 16, maxErrorLines: 30, exemptTools: [] },
    dedupe: { enabled: true, windowSec: 90 },
  })
  const command = h.command('frugal')
  assert.ok(command, 'frugal command should be registered')
  const selected = await command.handler({ agent: { id: 'ad-cmd' }, rawInput: 'adaptive' })
  assert.equal(selected.kind, 'success')
  assert.match(selected.text, /自适应/)
  const report = await command.handler({ agent: { id: 'ad-cmd' }, rawInput: '' })
  assert.equal(report.kind, 'success')
  assert.match(report.text, /节俭纪律：自适应/)
  assert.match(report.text, /折叠：按任务类型自动调整/)
  assert.match(report.text, /简单问答\/网页修改沿用设置/)

  await h.preStep({ agent: { id: 'ad-cmd' }, messages: [{ role: 'user', content: '一句话说明什么是缓存' }] })
  const output = Array.from({ length: 70 }, (_, i) => `INFO probe ${i} ` + 'q'.repeat(85)).join('\n')
  assert.ok(output.length > 4000 && output.length < 12000)
  const folded = await h.post(exec('ad-cmd', 'cmd-1'), result(output))
  assert.ok(folded.content, 'session-level adaptive mode should take effect on the next tool output')
  assert.ok(folded.content[0].text.length < output.length)
})

test('long JSON uses structured folding through the Host hook and keeps the full original spilled', async () => {
  const h = makeHost({ ingress: { enabled: false }, folding: { enabled: true, structured: true, maxToolChars: 2500, headLines: 12, tailLines: 6, maxErrorLines: 8, exemptTools: [] } })
  const payload = {
    meta: { source: 'unit-test', count: 900 },
    items: Array.from({ length: 900 }, (_, i) => ({ id: i, name: 'item-' + i, status: i % 20 === 0 ? 'error' : 'ok', note: 'z'.repeat(40) })),
  }
  const original = JSON.stringify(payload, null, 2)
  const decision = await h.post(exec('json-agent', 'json-1'), result(original))
  assert.ok(decision.content)
  const text = decision.content[0].text
  assert.ok(text.length < original.length)
  assert.ok(text.includes('items'))
  assert.ok(text.includes('900'))
  assert.ok(text.includes('已折叠'))
  const pathMatch = text.match(/([A-Za-z]:[\\/][^\s，]+thrift-spill[\\/][^\s，]+\.txt)/)
  assert.ok(pathMatch, 'fold marker must include the spill path')
  const spilled = await readFile(pathMatch[1], 'utf8')
  assert.ok(spilled.includes('"count": 900'))
  assert.ok(spilled.includes('item-899'))
})

test('long terminal logs fold repeated lines through the Host hook and restore from spill', async () => {
  const h = makeHost({ folding: { enabled: true, structured: true, maxToolChars: 2000, headLines: 5, tailLines: 4, maxErrorLines: 12, exemptTools: [] } })
  const lines = [
    '2026-03-01 08:00:00 INFO service boot',
    ...Array.from({ length: 120 }, (_, i) => `2026-03-01 08:00:${String(i % 60).padStart(2, '0')} INFO poll id=${i} latency=${i}ms ok=1`),
    '2026-03-01 08:02:00 ERROR upstream connection refused',
    '    at connect (/srv/app/src/client.js:77:9)',
    '2026-03-01 08:02:01 WARN retry scheduled',
    '2026-03-01 08:02:02 INFO drain complete',
  ]
  const original = lines.join('\n')
  const decision = await h.post(exec('terminal-agent', 'log-1'), result(original))
  assert.ok(decision.content)
  const text = decision.content[0].text
  assert.ok(text.length < original.length)
  assert.ok(text.includes('终端日志摘要（terminal-log）'))
  assert.ok(text.includes('upstream connection refused'))
  assert.ok(text.includes('/srv/app/src/client.js:77:9'))
  assert.ok(text.includes('WARN retry scheduled'))
  assert.ok(text.includes('service boot'))
  assert.ok(text.includes('drain complete'))
  assert.match(text, /×120/)
  assert.ok(text.includes('thrift-spill'))
  const spillMatch = text.match(/([A-Za-z]:[\\/][^\s，]+thrift-spill[\\/][^\s，]+\.txt)/)
  assert.ok(spillMatch, 'terminal fold marker must include the spill path')
  const spilled = await readFile(spillMatch[1], 'utf8')
  assert.ok(spilled.includes('poll id=73 latency=73ms ok=1'))
  assert.ok(spilled.includes('2026-03-01 08:02:00 ERROR upstream connection refused'))
  const stats = await get('/frugal/api?session=terminal-agent')
  assert.ok(stats.json.stats.session.structured >= 1)
  assert.equal(stats.json.stats.session.restores, 0)
  // 读取落盘原文才计一次恢复；读取普通文件不计。
  const restored = await h.post(
    exec('terminal-agent', 'read-1', 'read', { arguments: { path: spillMatch[1], offset: 1, limit: 5 } }),
    result(spilled),
  )
  assert.equal(restored.content, undefined, 'read stays exempt from folding/dedupe')
  const afterRestore = await get('/frugal/api?session=terminal-agent')
  assert.equal(afterRestore.json.stats.session.restores, 1)
  await h.post(
    exec('terminal-agent', 'read-2', 'read', { arguments: { path: join(project, 'normal-file.txt') } }),
    result('ordinary file'),
  )
  const afterNormalRead = await get('/frugal/api?session=terminal-agent')
  assert.equal(afterNormalRead.json.stats.session.restores, 1)
})

test('long failed tool results use safe error folding with summary, stack, repeat reference and spill path', async () => {
  const h = makeHost({ ingress: { enabled: false }, folding: { enabled: true, structured: true, maxToolChars: 4000, headLines: 24, tailLines: 14, maxErrorLines: 30, exemptTools: [] } })
  const lines = Array.from({ length: 600 }, (_, i) => `[INFO] worker loop ${i} ` + 'q'.repeat(100))
  lines[100] = 'ERROR: database connection refused'
  lines[101] = '    at connect (/app/src/db.js:42:5)'
  lines[102] = '    at async openPool (/app/src/pool.js:18:3)'
  lines[103] = '    at processTicksAndRejections (node:internal/process/task_queues:95:5)'
  lines[200] = 'ERROR: request 123 failed'
  lines[300] = 'ERROR: request 456 failed'
  lines[599] = 'Process exited with code 1'
  const original = lines.join('\n')
  const decision = await h.post(exec('err-agent', 'err-1'), errorResult(original))
  assert.ok(decision.content)
  const text = decision.content[0].text
  assert.ok(text.includes('database connection refused'))
  assert.ok(text.includes('/app/src/db.js:42:5'))
  assert.ok(text.includes('/app/src/pool.js:18:3'))
  assert.ok(text.includes('重复错误'))
  assert.ok(text.includes('Process exited with code 1'))
  assert.ok(text.includes('thrift-spill'))
  assert.ok(text.length < original.length)
  const spillMatch = text.match(/([A-Za-z]:[\\/][^\s，]+thrift-spill[\\/][^\s，]+\.txt)/)
  assert.ok(spillMatch)
  const spilledError = await readFile(spillMatch[1], 'utf8')
  assert.ok(spilledError.includes('worker loop 500'))
  assert.ok(spilledError.includes('Process exited with code 1'))

  const shortError = await h.post(exec('err-agent', 'err-2'), errorResult('ERROR: not found'))
  assert.equal(shortError.content, undefined)
})

test('cost statistics are removed: legacy pricing is ignored and only Frugal effect metrics remain', async () => {
  const legacyPricing = {
    currency: 'USD',
    cnyPerUsd: 7.2,
    charsPerToken: 3,
    models: [{ id: 'legacy', model: 'legacy-model', input: 9, output: 27 }],
  }
  const h = makeHost({
    mode: 'lean',
    pricing: legacyPricing,
    folding: { enabled: true, structured: true, maxToolChars: 12000, headLines: 40, tailLines: 16, maxErrorLines: 30, exemptTools: [] },
  })
  const before = await get('/frugal/api?dashboard=1&range=month')
  assert.equal(before.code, 200)
  assert.equal(before.json.settings.pricing, undefined, 'legacy pricing config is safely ignored')
  assert.equal(before.json.dashboard, undefined, 'no built-in cost dashboard payload')
  assert.equal(before.json.pricing, undefined)
  assert.equal(before.json.stats.outputs, undefined)
  for (const key of ['folds', 'dedupes', 'structured', 'restores', 'originalChars', 'finalChars', 'savedChars', 'chars', 'tokensSaved']) {
    assert.equal(typeof before.json.stats[key], 'number', key)
  }
  assert.equal(before.json.stats.tokensSaved, Math.round(before.json.stats.savedChars / 3))

  const lines = []
  for (let i = 1; i <= 100; i += 1) lines.push(`line ${i} ` + 'x'.repeat(160))
  const original = lines.join('\n')
  const folded = await h.post(exec('frugal-effects', 'effects-1'), result(original))
  assert.ok(folded.content[0].text.includes('已折叠'))
  const after = await get('/frugal/api')
  assert.equal(after.code, 200)
  assert.equal(after.json.stats.folds, before.json.stats.folds + 1)
  assert.equal(after.json.stats.originalChars - before.json.stats.originalChars, original.length)
  const finalDelta = after.json.stats.finalChars - before.json.stats.finalChars
  assert.ok(finalDelta > 0 && finalDelta < original.length)
  assert.equal(after.json.stats.savedChars - before.json.stats.savedChars, original.length - finalDelta)
  assert.equal(after.json.stats.tokensSaved, Math.round(after.json.stats.savedChars / 3))
  assert.equal(after.json.stats.chars, after.json.stats.savedChars)
  assert.equal(JSON.stringify(after.json.stats).includes('cost'), false)
})

test('frugal API exposes live context tokens and cache hit rate from assistant usage', async () => {
  const h = makeHost({})
  h.event({ id: 'live-agent' }, {
    type: 'assistant/message',
    data: { usage: { inputTokens: 6000, cacheReadTokens: 24000, cacheWriteTokens: 0, outputTokens: 500 } },
  })
  const got = await get('/frugal/api?session=live-agent')
  assert.equal(got.code, 200)
  assert.equal(got.json.live.contextTokens, 30000)
  assert.equal(got.json.live.cacheReadTokens, 24000)
  assert.equal(got.json.live.cacheHitRate, 0.8)
})

test('project_context Host tool excludes secrets, recovers corruption and degrades on unwritable cache without blocking reads', async (t) => {
  const p2project = await mkdtemp(join(tmpdir(), 'frugal-project-p2-'))
  const degradedProject = await mkdtemp(join(tmpdir(), 'frugal-project-p2-degraded-'))
  t.after(async () => {
    await rm(p2project, { recursive: true, force: true })
    await rm(degradedProject, { recursive: true, force: true })
  })
  await mkdir(join(p2project, 'src'), { recursive: true })
  await writeFile(join(p2project, 'package.json'), JSON.stringify({ name: 'p2-safe-demo', version: '1.0.0' }))
  await writeFile(join(p2project, '.env'), 'DEEPSEEK_API_KEY=sk-test_1234567890abcdefghijklmnop\n')
  await writeFile(join(p2project, 'src', 'app.js'), "import { safe } from './safe.js'\nexport function App() { return safe }\n")
  await writeFile(join(p2project, 'src', 'safe.js'), 'export const safe = 1\nexport function SafeView() { return null }\n')
  await writeFile(join(p2project, 'src', 'credentials.js'), 'export const password = "SuperSecretValue123"\nexport function SecretVault() { return null }\n')

  const h = makeHost({ project: { enabled: true, maxFiles: 100, maxFileBytes: 262144, maxDepth: 8 } })
  const tool = h.tool('project_context')
  const ctxFor = (cwd) => ({ host: { cwd }, agent: { id: 'p2-agent', session: { id: 'p2-agent' } } })
  const first = await tool.execute({ action: 'get' }, ctxFor(p2project))
  assert.equal(first.firstVisit, true)
  assert.equal(first.cachePersisted, true)
  assert.ok(first.stats.skippedSensitive >= 2)
  assert.ok(first.outline.includes('SafeView'))
  for (const forbidden of ['SuperSecretValue123', 'sk-test_1234567890abcdefghijklmnop', 'SecretVault', 'credentials.js', '.env']) {
    assert.ok(!first.outline.includes(forbidden) && !first.message.includes(forbidden))
  }
  assert.ok(first.message.includes('已排除'))
  await assert.rejects(
    () => tool.execute({ action: 'remember', text: 'password = "AnotherSecret12345"', files: [] }, ctxFor(p2project)),
    /敏感|凭据/,
  )
  const remembered = await tool.execute(
    { action: 'remember', text: 'App 引用安全模块', files: ['src/app.js', 'src/safe.js'] },
    ctxFor(p2project),
  )
  assert.ok(remembered.note.id)
  assert.ok(!remembered.message.includes('SuperSecretValue123'))

  // 向真实 Host 使用的 state.json 注入损坏内容，下一次工具调用必须自动重建。
  const realP2 = await realpath(p2project)
  const key = process.platform === 'win32' ? realP2.replace(/\\/g, '/').toLowerCase() : realP2.replace(/\\/g, '/')
  const stateFile = join(home, 'frugal-projects', createHash('sha1').update(key).digest('hex'), 'state.json')
  await writeFile(stateFile, '{broken json')
  const recovered = await tool.execute({ action: 'get' }, ctxFor(p2project))
  assert.equal(recovered.firstVisit, true)
  assert.equal(recovered.cachePersisted, true)
  assert.deepEqual(recovered.notes, [])
  assert.ok(recovered.outline.includes('SafeView'))
  assert.ok(!recovered.message.includes('SuperSecretValue123'))
  assert.equal(JSON.parse(await readFile(stateFile, 'utf8')).version, 1)

  // 把缓存状态路径占成目录，模拟缓存不可写：工具返回实时索引与警告，不抛错。
  await mkdir(join(degradedProject, 'src'), { recursive: true })
  await writeFile(join(degradedProject, 'src', 'only.js'), 'export function DegradedView() { return null }\n')
  const realDegraded = await realpath(degradedProject)
  const degradedKey = process.platform === 'win32' ? realDegraded.replace(/\\/g, '/').toLowerCase() : realDegraded.replace(/\\/g, '/')
  const degradedStateDir = join(home, 'frugal-projects', createHash('sha1').update(degradedKey).digest('hex'), 'state.json')
  await mkdir(degradedStateDir, { recursive: true })
  const degraded = await tool.execute({ action: 'get' }, ctxFor(degradedProject))
  assert.equal(degraded.cachePersisted, false)
  assert.ok(degraded.warning.includes('缓存状态暂时无法写入'))
  assert.ok(degraded.message.includes('缓存状态暂时无法写入'))
  assert.ok(degraded.outline.includes('DegradedView'))
  assert.equal((await lstat(degradedStateDir)).isDirectory(), true)
  await assert.rejects(
    () => tool.execute({ action: 'remember', text: '不可写缓存', files: [] }, ctxFor(degradedProject)),
    /不可写/,
  )

  // 项目缓存异常期间，正常 read 工具结果仍走原有豁免/后处理路径，不被折叠或拦截。
  const normalRead = await h.post(
    exec('p2-agent', 'p2-read', 'read', { arguments: { path: join(degradedProject, 'src', 'only.js') } }),
    result('export function DegradedView() { return null }\n'),
  )
  assert.equal(normalRead.kind, 'accept')
  assert.equal(normalRead.value, undefined)
  assert.equal(normalRead.content, undefined)

  const cfg = await get('/frugal/api')
  assert.equal(cfg.json.settings.project.maxProjects, 64)
  assert.equal(cfg.json.settings.project.retentionDays, 30)
})

test.after(async () => {
  for (const item of hosts) for (const cleanup of item.cleanups) cleanup()
  await new Promise((resolve) => setTimeout(resolve, 50))
  await rm(home, { recursive: true, force: true })
  await rm(project, { recursive: true, force: true })
})
