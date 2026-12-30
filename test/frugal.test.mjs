import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-test-'))
process.env.DSH_HOME = home

// Simulate an existing v2 stats file written before cost statistics were removed:
// `outputs`, `days`, `chars` and `tokensSaved` must be tolerated and dropped on the next write.
await writeFile(join(home, 'frugal-stats.json'), JSON.stringify({
  version: 2,
  updatedAt: new Date().toISOString(),
  totals: { outputs: 9, folds: 2, dedupes: 1, structured: 1, restores: 2, originalChars: 1000, finalChars: 300, savedChars: 700, chars: 700, tokensSaved: 233 },
  sessions: [['legacy-v2', { outputs: 9, folds: 2, dedupes: 1, structured: 1, restores: 2, originalChars: 1000, finalChars: 300, savedChars: 700, chars: 700 }]],
  days: { '2026-01-01': { outputs: 9, folds: 2, dedupes: 1, savedChars: 700 } },
}))

const { apply, pruneSpills } = await import('../index.js')

const routes = new Map()
const captured = { saved: null }
const hosts = []
const tools = new Map()

function host(config) {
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
    commands: { register: () => () => {} },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
  }
  apply(ctx, config)
  const entry = {
    cleanups,
    section: () => sectionDef,
    preStep: (payload) => listeners.get('agent/pre-step')(payload, async () => ({ kind: 'enter' })),
    post: (exec, result) => listeners.get('tools/post-execute')(exec, result, async () => ({ kind: 'accept' })),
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

async function post(payload) {
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = '/frugal/api'
  req.headers = { host: '127.0.0.1:1' }
  req.destroy = () => {}
  const res = fakeRes()
  const promise = routes.get('/frugal').handler(req, res)
  req.emit('data', Buffer.from(JSON.stringify(payload)))
  req.emit('end')
  await promise
  return { code: res.code, json: JSON.parse(res.body) }
}

const exec = (agentId, callId = 'c1') => ({ name: 'pwsh', callId, agent: { id: agentId, session: { id: agentId } } })
const result = (text) => ({ isError: false, content: [{ type: 'text', text }] })

test('API exposes thirteen rules and defaults', async () => {
  host({})
  const got = await get('/frugal/api')
  assert.equal(got.code, 200)
  assert.equal(got.json.rules.length, 13)
  assert.equal(got.json.settings.rules.evidence, false)
  assert.equal(got.json.settings.rules.fresh, false)
  assert.equal(got.json.settings.rules.session, true)
  assert.equal(got.json.settings.rules.project, true)
  assert.equal(got.json.settings.dedupe.enabled, false)
  assert.equal(got.json.settings.folding.headLines, 40)
  assert.equal(got.json.settings.folding.maxToolChars, 12000)
  assert.equal(got.json.settings.folding.structured, true)
  assert.equal(got.json.settings.pricing, undefined)
  assert.equal(got.json.settings.project.enabled, true)
  assert.ok(tools.has('project_context'))
  assert.equal(got.json.stats.persisted, true)
  assert.equal(got.json.stats.folds, 2)
  assert.equal(got.json.stats.savedChars, 700)
  assert.equal(got.json.stats.tokensSaved, 233)
  assert.equal(got.json.stats.outputs, undefined)
  assert.ok(got.json.stats.sessions.some((item) => item.id === 'legacy-v2'))
})

test('task mode prioritizes completion and accuracy in the prompt', async () => {
  const h = host({ mode: 'task', answerBudgetChars: 100 })
  const text = h.section().text({ session: { id: 'x' } })
  assert.ok(text.includes('任务模式'))
  assert.ok(text.includes('完成度'))
  assert.ok(!text.includes('输出比输入贵'))
  assert.ok(!text.includes('100 字'))
})

test('task mode lifts the fold floor and closes dedupe', async () => {
  const h = host({ mode: 'task', ingress: { enabled: false }, folding: { enabled: true, maxToolChars: 8000, headLines: 10, tailLines: 5, maxErrorLines: 5, exemptTools: [] }, dedupe: { enabled: true, windowSec: 90 } })
  const one = await h.post(exec('t1'), result('x'.repeat(15000)))
  assert.equal(one.content, undefined)
  const same = 'z'.repeat(600)
  const a = await h.post(exec('t1', 'u1'), result(same))
  const b = await h.post(exec('t1', 'u2'), result(same))
  assert.equal(a.content, undefined)
  assert.equal(b.content, undefined)
})

test('client save button never passes the click event as settings', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(!/onClick:\s*save\b/.test(source))
  assert.ok(source.includes('nativeEvent'))
})

test('client links to usage-details plugin and contains no built-in cost dashboard', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('/token-ledger/api?days=1'))
  assert.ok(!source.includes('/frugal/api?dashboard=1'))
  assert.ok(!source.includes('PriceEditor'))
  assert.ok(!source.includes('pricing'))
  assert.ok(source.includes('不是实际 API 账单节省'))
})

test('client registers the composer telemetry dock and stage-fold settings', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('conversation.composer.dock'))
  assert.ok(source.includes('FrugalDock'))
  assert.ok(source.includes('/frugal/api?session='))
  assert.ok(source.includes('启用阶段折叠'))
  assert.ok(source.includes('frugal_fold'))
  assert.ok(source.includes("'· 省 ' + fmtTokens(saved)"))
  assert.ok(!source.includes("'折叠 ' + folds"))
})

test('client dock is collapsible and remembers its open state', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(source.includes('dsh-frugal-dock-open'))
  assert.ok(source.includes("'aria-expanded'"))
  assert.ok(source.includes("'▸'"))
  assert.ok(source.includes("'▾'"))
  assert.ok(source.includes("type: 'button'"))
})

test('bundle mounts the official compaction takeover entry', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.exports['./compaction'], './lib/compaction/shell.js')
  const patch = await readFile(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
  assert.ok(patch.includes('frugal-compaction'))
  assert.ok(patch.includes('dsh-frugal/compaction'))
  const gate = await readFile(new URL('../lib/compaction/gate.js', import.meta.url), 'utf8')
  assert.ok(gate.includes('FrugalCompactionEngine'))
  const engine = await readFile(new URL('../lib/compaction/index.js', import.meta.url), 'utf8')
  assert.ok(engine.includes('extends BasicCompactionEngine'))
  assert.ok(engine.includes('compactIfNeeded'))
  // 预压缩必须读取主插件写入的用户设置（frugal-compaction 自身 config 恒为空），
  // 且不能在每次 pressure 触发时按固定 48K 默认阈值先行小切。
  assert.ok(engine.includes('getFrugalConfig'))
  assert.ok(engine.includes('pressureLine'))
  assert.ok(!engine.includes('totalTokens >= 48000'))
  const bridge = await readFile(new URL('../lib/policy-state.js', import.meta.url), 'utf8')
  assert.ok(bridge.includes('setFrugalConfig') && bridge.includes('getFrugalConfig'))
  const main = await readFile(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(main.includes('setFrugalConfig(config)'))
})

test('braking and pre-compaction resolve the routed context window instead of the 262K fallback', async () => {
  const { resolveSessionWindowTokens, evaluateBraking } = await import('../lib/economics.js')
  const agent = { session: { header: {}, requestContext: () => ({ contextWindow: 1000000 }) } }
  assert.equal(resolveSessionWindowTokens(agent, { windowTokens: 0 }), 1000000)
  assert.equal(resolveSessionWindowTokens({ session: { header: {}, requestContext: () => { throw new Error('x') } } }, { windowTokens: 0 }), 0)
  // 1M 窗口下 112K 上下文 + 30K 新输出不应触发物理刹车；旧的 262K 回退会误刹。
  assert.equal(evaluateBraking({ totalTokens: 112225, outputTokens: 30358, windowTokens: 0 }).brake, true)
  assert.equal(evaluateBraking({ totalTokens: 112225, outputTokens: 30358, windowTokens: 1000000 }).brake, false)
})

test('folding keeps head, tail and error lines', async () => {
  const h = host({ ingress: { enabled: false }, folding: { enabled: true, maxToolChars: 8000, headLines: 5, tailLines: 3, maxErrorLines: 2, exemptTools: [] } })
  const lines = []
  for (let i = 1; i <= 120; i++) lines.push(i === 50 ? 'ERROR: boom happened' : `line ${i} ` + 'x'.repeat(80))
  const big = lines.join('\n')
  const decision = await h.post(exec('s1'), result(big))
  const text = decision.content[0].text
  assert.ok(text.includes('line 1 '))
  assert.ok(text.includes('line 5 '))
  assert.ok(!text.includes('line 6 '))
  assert.ok(text.includes('ERROR: boom happened'))
  assert.ok(text.includes('line 120'))
  assert.ok(text.includes('已折叠'))
  assert.ok(text.length < big.length)
})

test('a single huge line falls back to character clipping', async () => {
  const h = host({ folding: { enabled: true, maxToolChars: 8000, headLines: 5, tailLines: 3, maxErrorLines: 2 } })
  const decision = await h.post(exec('s2'), result('y'.repeat(20000)))
  assert.ok(decision.content[0].text.includes('已折叠'))
})

test('folding keeps Chinese error lines', async () => {
  const h = host({ ingress: { enabled: false }, folding: { enabled: true, maxToolChars: 8000, headLines: 3, tailLines: 2, maxErrorLines: 2, exemptTools: [] } })
  const lines = []
  for (let i = 1; i <= 120; i++) lines.push(i === 60 ? '构建失败：找不到模块 foo' : `line ${i} ` + 'x'.repeat(80))
  const decision = await h.post(exec('s3'), result(lines.join('\n')))
  assert.ok(decision.content[0].text.includes('构建失败：找不到模块 foo'))
})

test('identical output inside the window is deduped', async () => {
  const h = host({ dedupe: { enabled: true, windowSec: 90 }, folding: { enabled: false } })
  const same = 'z'.repeat(600)
  const first = await h.post(exec('a', 'd1'), result(same))
  const second = await h.post(exec('a', 'd2'), result(same))
  assert.equal(first.content, undefined)
  assert.ok(second.content[0].text.includes('去重'))
  const other = await h.post(exec('b', 'd3'), result(same))
  assert.ok(!other.content || !other.content[0].text.includes('去重'))
})

test('a folded copy is never used as a dedupe reference', async () => {
  const h = host({ dedupe: { enabled: true, windowSec: 90 }, folding: { enabled: true, maxToolChars: 300, headLines: 4, tailLines: 2, maxErrorLines: 2 } })
  const huge = ('q'.repeat(100) + '\n').repeat(30)
  const first = await h.post(exec('c', 'h1'), result(huge))
  const second = await h.post(exec('c', 'h2'), result(huge))
  assert.ok(first.content[0].text.includes('已折叠'))
  assert.ok(!second.content[0].text.includes('去重'))
})

test('savings are persisted to disk', async () => {
  for (const item of hosts) for (const cleanup of item.cleanups) cleanup()
  await new Promise((resolve) => setTimeout(resolve, 400))
  const data = JSON.parse(await readFile(join(home, 'frugal-stats.json'), 'utf8'))
  assert.equal(data.version, 2)
  assert.ok(data.totals.folds >= 1)
  assert.ok(data.totals.dedupes >= 1)
  assert.ok(data.totals.savedChars > 0)
  assert.ok(data.totals.originalChars >= data.totals.savedChars)
  assert.ok(data.totals.finalChars > 0)
  assert.ok(data.totals.folds >= 3)
  assert.equal(data.totals.outputs, undefined)
  assert.equal(data.totals.chars, undefined)
  assert.equal(data.totals.tokensSaved, undefined)
  assert.equal(data.days, undefined)
  assert.ok(data.sessions.some(([id]) => id === 'legacy-v2'))
})

test('POST saves settings through the config editor', async () => {
  host({})
  const saved = await post({ settings: { dedupe: { enabled: false, windowSec: 0 } } })
  assert.equal(saved.code, 200)
  assert.equal(captured.saved.dedupe.enabled, false)
})

test('POST persists project settings and ignores legacy pricing payloads', async () => {
  host({})
  const saved = await post({ settings: {
    pricing: {
      currency: 'CNY', symbol: '¥', charsPerToken: 2.5,
      models: [
        { id: 'deepseek-flash', label: 'DeepSeek Flash', provider: 'deepseek-account', model: 'deepseek-flash', input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8, offpeakEnabled: true, offpeakInput: 1, offpeakCacheRead: 0.02, offpeakCacheWrite: 0, offpeakOutput: 4 },
        { id: 'my-model', label: '我的模型', provider: 'openai', model: 'gpt-test', input: 1.25, cacheRead: 0.125, cacheWrite: 1.5, output: 5.5, offpeakEnabled: false, offpeakInput: 0, offpeakCacheRead: 0, offpeakCacheWrite: 0, offpeakOutput: 0 },
      ],
    },
    project: { enabled: true, maxFiles: 800, maxFileBytes: 262144, maxDepth: 8, ignoreDirs: ['node_modules', 'custom-ignore'] },
  } })
  assert.equal(saved.code, 200)
  assert.equal(saved.json.settings.pricing, undefined)
  assert.equal(captured.saved.pricing, undefined)
  assert.equal(captured.saved.project.maxFiles, 800)
  assert.deepEqual(captured.saved.project.ignoreDirs, ['node_modules', 'custom-ignore'])
  assert.equal(captured.saved.project.enabled, true)
})

test('spill retention removes old files and caps the count', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'frugal-spill-'))
  const old = join(dir, 'old.txt')
  await writeFile(old, 'old')
  const past = new Date(Date.now() - 10 * 86400000)
  await utimes(old, past, past)
  for (const name of ['r1.txt', 'r2.txt', 'r3.txt']) await writeFile(join(dir, name), 'x')

  const result = await pruneSpills(dir, { retentionDays: 7, maxFiles: 2 })
  const left = await readdir(dir)
  assert.equal(result.total, 4)
  assert.equal(result.removed, 2)
  assert.equal(left.length, 2)
  assert.ok(!left.includes('old.txt'))
  await rm(dir, { recursive: true, force: true })
})

test('spill retention with zero limits removes nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'frugal-spill-'))
  const old = join(dir, 'old.txt')
  await writeFile(old, 'old')
  const past = new Date(Date.now() - 400 * 86400000)
  await utimes(old, past, past)
  const result = await pruneSpills(dir, { retentionDays: 0, maxFiles: 0 })
  assert.equal(result.removed, 0)
  assert.equal((await readdir(dir)).length, 1)
  await rm(dir, { recursive: true, force: true })
})

test('loop guard blocks nearly-identical results and rejects the next step', async () => {
  const h = host({ folding: { enabled: false }, dedupe: { enabled: false }, loopGuard: { maxIdenticalResults: 6, maxConsecutiveSameTool: 100 } })
  const agent = { id: 'loop-a', session: { id: 'loop-a' } }
  const text = (i) => `status: only session active at 2026-12-27T18:00:0${i}.000Z lines=${100 + i} now=2026-12-27T18:00:0${i}.000Z`
  for (let i = 1; i <= 5; i += 1) {
    const decision = await h.post({ name: 'pwsh', callId: `c${i}`, agent }, result(text(i)))
    assert.notEqual(decision.kind, 'block')
  }
  const blocked = await h.post({ name: 'pwsh', callId: 'c6', agent }, result(text(6)))
  assert.equal(blocked.kind, 'block')
  assert.match(blocked.feedback[0].text, /循环保护/)
  assert.match(blocked.feedback[0].text, /几乎相同/)
  const rejected = await h.preStep({ agent, messages: [{ role: 'tool', source: { kind: 'tool' } }] })
  assert.equal(rejected.kind, 'reject')
  const fresh = await h.preStep({ agent, messages: [{ role: 'user', source: { kind: 'user' } }] })
  assert.equal(fresh.kind, 'enter')
})

test('loop guard blocks consecutive calls to the same non-exempt tool', async () => {
  const h = host({ folding: { enabled: false }, dedupe: { enabled: false }, loopGuard: { maxConsecutiveSameTool: 10, maxIdenticalResults: 100 } })
  const agent = { id: 'loop-b', session: { id: 'loop-b' } }
  let last
  for (let i = 1; i <= 10; i += 1) {
    last = await h.post({ name: 'bcdp_click', callId: `d${i}`, agent }, result(`different output number ${i} with enough characters to avoid short-result handling`))
  }
  assert.equal(last.kind, 'block')
  assert.match(last.feedback[0].text, /同一工具/)
})

test('loop guard exempts shell tools from same-tool counting but still blocks identical results', async () => {
  const h = host({ folding: { enabled: false }, dedupe: { enabled: false }, loopGuard: { maxConsecutiveSameTool: 3, maxIdenticalResults: 100 } })
  const agent = { id: 'loop-shell', session: { id: 'loop-shell' } }
  for (let i = 1; i <= 8; i += 1) {
    const decision = await h.post({ name: 'pwsh', callId: `s${i}`, agent }, result(`different command output ${i} with enough characters to be considered a real result`))
    assert.notEqual(decision.kind, 'block')
  }
  const same = host({ folding: { enabled: false }, dedupe: { enabled: false }, loopGuard: { maxConsecutiveSameTool: 100, maxIdenticalResults: 3 } })
  const agent2 = { id: 'loop-shell-same', session: { id: 'loop-shell-same' } }
  let last
  for (let i = 1; i <= 3; i += 1) {
    last = await same.post({ name: 'pwsh', callId: `t${i}`, agent: agent2 }, result(`status: only session active at 2026-12-27T18:00:0${i}.000Z lines=${100 + i}`))
  }
  assert.equal(last.kind, 'block')
  assert.match(last.feedback[0].text, /几乎相同/)
})

test('loop guard exempts batch read tools and can be disabled', async () => {
  const h = host({ folding: { enabled: false }, dedupe: { enabled: false }, loopGuard: { maxConsecutiveSameTool: 3, maxIdenticalResults: 100 } })
  const agent = { id: 'loop-c', session: { id: 'loop-c' } }
  for (let i = 1; i <= 5; i += 1) {
    const decision = await h.post({ name: 'read', callId: `r${i}`, agent }, result(`file ${i} content with enough characters to be considered a real result`))
    assert.notEqual(decision.kind, 'block')
  }
  const off = host({ folding: { enabled: false }, dedupe: { enabled: false }, loopGuard: { enabled: false } })
  const agent2 = { id: 'loop-d', session: { id: 'loop-d' } }
  for (let i = 1; i <= 8; i += 1) {
    const decision = await off.post({ name: 'pwsh', callId: `o${i}`, agent: agent2 }, result('identical output with enough characters to be considered a real result'))
    assert.notEqual(decision.kind, 'block')
  }
})

test('API exposes loop guard defaults', async () => {
  host({})
  const got = await get('/frugal/api')
  assert.equal(got.json.settings.loopGuard.enabled, true)
  assert.equal(got.json.settings.loopGuard.maxIdenticalResults, 6)
  assert.equal(got.json.settings.loopGuard.maxConsecutiveSameTool, 30)
  assert.ok(got.json.settings.loopGuard.exemptTools.includes('pwsh'))
  assert.ok(got.json.settings.loopGuard.exemptTools.includes('cua_run_code'))
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
