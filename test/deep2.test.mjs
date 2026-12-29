import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const home = await mkdtemp(join(tmpdir(), 'frugal-deep2-'))
process.env.DSH_HOME = home

const { verifyInheritedOwner } = await import('../lib/inheritance.js')
const { validateZstdFrames, repairZstdBuffer, repairSessionFile } = await import('../lib/repair-v4.js')
const { planInWorker, shutdownWorker } = await import('../lib/worker.js')
const { detectStatelessResponsesRoute, detectEngineMode, appendOnlyReason } = await import('../lib/route.js')
const { resolveReasoningGuardConfig, reasoningGuardActive } = await import('../lib/reasoning-guard.js')
const { revisionPlan, priceNotice } = await import('../lib/tables.js')
const { apply, resolveConfig } = await import('../index.js')

function makeSession(events, header = {}) {
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  return {
    id: header.id || 'child-1',
    header: { origin: 'user', ...header },
    inheritedEventCount: header.inheritedEventCount || 0,
    surface: { nodes: events.map((event) => event.seq) },
    eventAt: (seq) => bySeq.get(seq),
    snapshotEvents: () => events,
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
  }
}

test('分叉继承：父会话逐字节校验与唯一 owner 证明', () => {
  const events = [
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    { seq: 2, type: 'tool/result', data: { message: { role: 'tool', content: [{ type: 'text', text: 'world' }] } } },
    { seq: 3, type: 'session/end-seed', data: { inherited: true } },
    { seq: 4, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'child' }] } },
  ]
  const child = makeSession(events, { id: 'child-1', parentSession: 'parent-1', isSeeded: true, cwd: '/w', inheritedEventCount: 3 })
  const parent = makeSession(events.slice(0, 2), { id: 'parent-1', cwd: '/w' })
  const sessions = new Map([['parent-1', parent], ['child-1', child]])
  const verified = verifyInheritedOwner(child, 1, { sessions })
  assert.equal(verified.ok, true)
  assert.equal(verified.ownerId, 'parent-1')
  assert.equal(verified.reason, 'parent-verified')

  // 无 parentSession：唯一候选 owner
  const orphan = makeSession(events, { id: 'child-2', isSeeded: true, cwd: '/w', inheritedEventCount: 3 })
  const unique = verifyInheritedOwner(orphan, 1, { sessions: [parent, orphan] })
  assert.equal(unique.ok, true)
  assert.equal(unique.ownerId, 'parent-1')
  assert.equal(unique.reason, 'unique-owner')

  // 多个候选 → 拒绝
  const twin = makeSession(events.slice(0, 2), { id: 'parent-2', cwd: '/w' })
  const ambiguous = verifyInheritedOwner(orphan, 1, { sessions: [parent, twin, orphan] })
  assert.equal(ambiguous.ok, false)
  assert.equal(ambiguous.reason, 'owner-ambiguous')

  // 边界不是 session/end-seed → 拒绝
  const badBoundary = makeSession(events.map((event) => (event.seq === 3 ? { ...event, type: 'user/message' } : event)), { id: 'child-3', isSeeded: true, cwd: '/w', inheritedEventCount: 3 })
  assert.equal(verifyInheritedOwner(badBoundary, 1, { sessions: [parent, badBoundary] }).reason, 'bad-boundary')
})

test('repair-v4：Zstandard 帧校验、尾部垃圾截断与压缩日志修复', async () => {
  const events = [
    { seq: 1, type: 'user/message', data: {} },
    { seq: 2, type: 'compaction/prune', data: { shadowedSeqs: [1] } },
    { seq: 3, type: 'user/message', data: {}, sourceEventSeqs: [99] },
  ]
  const jsonl = events.map((event) => JSON.stringify(event)).join('\n') + '\n'
  const compressed = zstdCompressSync(Buffer.from(jsonl, 'utf8'))
  const valid = validateZstdFrames(compressed)
  assert.equal(valid.ok, true)
  assert.ok(valid.frames.length >= 1)

  const withGarbage = Buffer.concat([compressed, Buffer.from('not-a-zstd-frame')])
  const repairedBuffer = repairZstdBuffer(withGarbage)
  assert.equal(repairedBuffer.changed, true)
  assert.equal(repairedBuffer.buffer.length, compressed.length)

  const file = join(home, 'session.jsonl.zst')
  await writeFile(file, compressed)
  const result = await repairSessionFile(file, { dryRun: false })
  assert.equal(result.ok, true)
  assert.equal(result.compressed, true)
  assert.equal(result.removedPrunes, 1)
  assert.equal(result.fixedRefs, 1)
  const after = zstdDecompressSync(await readFile(file)).toString('utf8')
  assert.ok(!after.includes('compaction/prune'))
  assert.ok(after.includes('"seq":3'))
  const backup = await readFile(`${file}.bak`)
  assert.equal(backup.length, compressed.length)
})

test('后台 worker：小切计划在 worker 中计算 keepCount', async () => {
  const numericText = ['id,value', ...Array.from({ length: 20 }, (_, i) => `${i + 1},${i * 2}`)].join('\n')
  const plan = await planInWorker({
    rounds: [
      { tokens: 500, text: 'plain text without table' },
      { tokens: 500, text: numericText },
      { tokens: 500, text: 'plain text' },
    ],
    localCut: { keepRounds: 1, keepRoundTokens: 0, protectNumericGroups: true, numericKeepMaxTokens: 24000 },
    totalTokens: 10000,
  })
  assert.ok(plan)
  assert.ok(plan.keepCount >= 2, `numeric round should be protected, got ${plan.keepCount}`)
  shutdownWorker()
})

test('路由与缓存检测：无状态 Responses、代理缓存、append-only 场景', () => {
  assert.equal(detectStatelessResponsesRoute({ api: 'openai-responses', store: false }).statelessResponses, true)
  assert.equal(detectStatelessResponsesRoute({ api: 'openai-completions', store: false }).statelessResponses, false)
  assert.equal(detectEngineMode({ baseUrl: 'http://127.0.0.1:8080/v1' }), 'local')
  assert.equal(detectEngineMode({ baseUrl: 'https://proxy.example.com/v1' }), 'local')
  assert.equal(detectEngineMode({ baseUrl: 'https://api.deepseek.com' }), 'cloud')
  assert.equal(detectEngineMode({ engineMode: 'local', baseUrl: 'https://api.deepseek.com' }), 'local')
  assert.equal(appendOnlyReason({ header: { origin: 'subagent' } }), 'subagent')
  assert.equal(appendOnlyReason({ header: { isSeeded: true } }), 'inherited')
  assert.equal(appendOnlyReason({ header: { origin: 'user' } }), null)
})

test('推理保护三态：off/on/auto', () => {
  const off = resolveReasoningGuardConfig({ mode: 'off' })
  assert.equal(off.enabled, false)
  assert.equal(reasoningGuardActive(off, makeSession([])), false)
  const on = resolveReasoningGuardConfig({ mode: 'on' })
  assert.equal(on.enabled, true)
  assert.equal(reasoningGuardActive(on, makeSession([])), true)
  const auto = resolveReasoningGuardConfig({ mode: 'auto' })
  assert.equal(reasoningGuardActive(auto, makeSession([])), false)
  const protectedSession = makeSession([
    { seq: 1, type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'x', signature: 'sig' }] } } },
  ])
  assert.equal(reasoningGuardActive(auto, protectedSession), true)
})

test('数值表修订计划与价格提示', () => {
  const before = ['id,value', '1,10', '2,20', '3,30'].join('\n')
  const after = ['id,value', '1,10', '2,25', '3,30', '4,40'].join('\n')
  const plan = revisionPlan(before, after, { maxChars: 500 })
  assert.ok(plan)
  assert.match(plan.text, /~ \[2\] 2: value: 20 → 25/)
  assert.match(plan.text, /\+ \[4\] 4 \| 40/)
  const notice = priceNotice({ savedTokens: 1000, costTokens: 200 })
  assert.match(notice, /净收益约 800 token/)
  assert.match(notice, /缓存等价 token/)
})

test('subagent 统计与 API 暴露', async () => {
  const tools = new Map()
  const routes = new Map()
  const listeners = new Map()
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) { const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list); return () => {} },
    get(name) {
      if (name === 'tools') return { get: (n) => tools.get(n), getAll: () => [...tools.values()], register: (def) => { tools.set(def.name, def); return () => {} } }
      if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 1000 }), estimateMessage: () => 10 }
      if (name === 'sessions') return { flush: async () => true }
      if (name === 'compaction') return {}
      return undefined
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register(def) { tools.set(def.name, def); return () => {} }, get: (n) => tools.get(n), getAll: () => [...tools.values()] },
  }
  apply(ctx, resolveConfig({ localCut: { enabled: false }, stageFold: { enabled: false } }))
  const session = {
    id: 'sub-1',
    header: { origin: 'subagent', parentSession: 'parent-1' },
    surface: { nodes: [] },
    eventAt: () => undefined,
    snapshotEvents: () => [],
  }
  for (const handler of listeners.get('session/event') || []) {
    handler(session, { type: 'assistant/message', data: { usage: { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 20, outputTokens: 30 } } })
  }
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = '/frugal/api?session=parent-1'
  req.headers = { host: '127.0.0.1:1' }
  const res = { code: 0, body: '', writeHead(code) { this.code = code }, end(body) { this.body = body } }
  await routes.get('/frugal').handler(req, res)
  const api = JSON.parse(res.body)
  assert.ok(Array.isArray(api.subagents))
  assert.equal(api.subagents.length, 1)
  assert.equal(api.subagents[0].sessionId, 'sub-1')
  assert.equal(api.subagents[0].parentSession, 'parent-1')
  assert.equal(api.subagents[0].promptTokens, 170)
  assert.equal(api.subagents[0].outputTokens, 30)
  assert.equal(api.subagents[0].steps, 1)
  assert.equal(api.engineMode, 'cloud')
})

test.after(async () => {
  shutdownWorker()
  await rm(home, { recursive: true, force: true })
})
