import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-advanced-'))
process.env.DSH_HOME = home

const { apply, resolveConfig } = await import('../index.js')
const { archiveShadow, readShadow, sha256Hex, shadowDir } = await import('../lib/shadow.js')
const { computeIngressThreshold, shouldOffloadMeasuredIngress, updateQOffload, resolveEconomicsConfig } = await import('../lib/economics.js')
const { ingressDecision, resolveIngressConfig } = await import('../lib/ingress.js')
const { buildDeterministicCompactionSummary } = await import('../lib/compaction/summary.js')

function makeCtx(extra = {}) {
  const listeners = new Map()
  const tools = new Map()
  const routes = new Map()
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) { const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list); return () => {} },
    get(name) {
      if (name === 'tools') return { get: (n) => tools.get(n), getAll: () => [...tools.values()], register: (def) => { tools.set(def.name, def); return () => {} } }
      if (name === 'tokenMeter') return { measure: () => ({ totalTokens: 120000 }), estimateMessage: (m) => Math.max(1, Math.ceil(JSON.stringify(m?.content ?? '').length / 4)) }
      if (name === 'sessions') return { flush: async () => true }
      if (name === 'compaction') return {}
      if (name === 'configEditor') return { edit: async () => {} }
      return extra.services?.[name]
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register(def) { tools.set(def.name, def); return () => {} }, get: (n) => tools.get(n), getAll: () => [...tools.values()] },
  }
  return { ctx, listeners, tools, routes }
}

test('Shadow archives are content-addressed, immutable and tamper-evident', async () => {
  const text = 'shadow-original-' + 'x'.repeat(500)
  const archived = await archiveShadow(text, { kind: 'test', sessionId: 's1' })
  assert.equal(archived.id, sha256Hex(text))
  assert.equal(archived.sha256, sha256Hex(text))
  const again = await archiveShadow(text, { kind: 'test' })
  assert.equal(again.reused, true)
  const read = await readShadow(archived.id)
  assert.equal(read.ok, true)
  assert.equal(read.text, text)
  // 篡改文件后必须报 hash-mismatch，而不是把损坏内容当原文。
  await writeFile(archived.path, text + 'tampered', 'utf8')
  const tampered = await readShadow(archived.id)
  assert.equal(tampered.ok, false)
  assert.equal(tampered.error, 'hash-mismatch')
  // 目录外路径被 ACL 拒绝。
  const outsidePath = join(home, 'outside.txt')
  await writeFile(outsidePath, 'outside', 'utf8')
  const outside = await readShadow(outsidePath)
  assert.equal(outside.ok, false)
  assert.equal(outside.error, 'outside-shadow')
})

test('frugal_context reads Shadow by hash id and verifies it', async () => {
  const archived = await archiveShadow('shadow-readback-content', { kind: 'test' })
  const { ctx, tools } = makeCtx()
  apply(ctx, resolveConfig({ localCut: { enabled: false }, stageFold: { enabled: false } }))
  const tool = tools.get('frugal_context')
  const session = { id: 'shadow-session', surface: { nodes: [] }, eventAt: () => undefined, deriveEventMessage: () => undefined, snapshotEvents: () => [] }
  const result = await tool.execute({ action: 'read', shadow: archived.id }, { agent: { session } })
  assert.match(result.message, /shadow-readback-content/)
  assert.match(result.message, /已校验/)
  const missing = await tool.execute({ action: 'read', shadow: '0'.repeat(64) }, { agent: { session } })
  assert.match(missing.message, /Shadow 读取失败/)
})

test('dynamic ingress economics raises the threshold when readbacks are likely', () => {
  const low = computeIngressThreshold({ qOffload: 0.1, latestTokens: 0, carrySteps: 0 })
  const high = computeIngressThreshold({ qOffload: 0.9, latestTokens: 0, carrySteps: 0 })
  assert.ok(high > low, `expected high q threshold > low q threshold, got ${high} vs ${low}`)
  const bigContext = computeIngressThreshold({ qOffload: 0.5, latestTokens: 200000, carrySteps: 0 })
  const smallContext = computeIngressThreshold({ qOffload: 0.5, latestTokens: 0, carrySteps: 0 })
  assert.ok(bigContext > smallContext, 'larger context should raise the rework cost and threshold')
  assert.equal(shouldOffloadMeasuredIngress({ totalTokens: 100, previewTokens: 1000 }), false)
  assert.equal(shouldOffloadMeasuredIngress({ totalTokens: 20000, previewTokens: 1000, qOffload: 0.1 }), true)
  assert.ok(updateQOffload(0.5, { readback: true }) > 0.5)
  assert.ok(updateQOffload(0.5, { steps: 5 }) < 0.5)
  const config = resolveEconomicsConfig({})
  assert.equal(config.rates.length, 3)
})

test('ingressDecision uses dynamic economics when enabled', () => {
  const ingress = resolveIngressConfig({ dynamic: true, minChars: 1000, economics: { qOffload: 0.5 } })
  const lowQ = ingressDecision(ingress, 'pwsh', 8000, { economics: { latestTokens: 0, carrySteps: 0, qOffload: 0.1 } })
  const highQ = ingressDecision(ingress, 'pwsh', 8000, { economics: { latestTokens: 0, carrySteps: 0, qOffload: 0.9 } })
  assert.ok(lowQ, 'low readback probability should archive an 8000-char output')
  assert.equal(highQ, null, 'high readback probability should keep an 8000-char output inline')
  const staticIngress = resolveIngressConfig({ dynamic: false, minChars: 12000 })
  assert.equal(ingressDecision(staticIngress, 'pwsh', 5000, { economics: { latestTokens: 0, carrySteps: 0, qOffload: 0.1 } }), null)
})

test('deterministic compaction summary handles tool-heavy input and skips pure chat', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '修复登录失败的问题' }] },
    { role: 'assistant', content: [{ type: 'text', text: '我先运行测试。' }, { type: 'tool-call', id: 'c1', name: 'pwsh', arguments: '{"command":"npm test"}' }] },
    { role: 'tool', content: [{ type: 'text', text: 'FAIL src/login.test.js\nError: expected 200 got 500\n' + 'x'.repeat(3000) }] },
    { role: 'assistant', content: [{ type: 'text', text: '定位到登录接口返回 500。' }] },
  ]
  const summary = buildDeterministicCompactionSummary({ messages }, { maxChars: 4000 })
  assert.ok(summary)
  assert.equal(summary.provider, 'frugal')
  assert.equal(summary.model, 'frugal-extract')
  const text = summary.summary[0].text
  assert.ok(text.length <= 4000)
  assert.match(text, /确定性压缩摘要/)
  assert.match(text, /工具结果摘要/)
  assert.match(text, /修复登录失败的问题/)
  assert.equal(buildDeterministicCompactionSummary({ messages: [{ role: 'user', content: '你好' }, { role: 'assistant', content: '你好' }] }), null)
})

test('fold notice falls back to a plain user message when host llm helpers are unavailable', async () => {
  const calls = []
  const llm = {
    stream(options) {
      calls.push(options)
      return { ok: true }
    },
  }
  const { ctx, listeners } = makeCtx({ services: { llm } })
  apply(ctx, resolveConfig({
    localCut: { enabled: false },
    folding: { enabled: false },
    stageFold: {
      enabled: true,
      notice: true,
      noticeMinTokens: 1000,
      noticeMinSavedTokens: 50,
      noticeCooldownMs: 0,
      keepRounds: 1,
      maxRoundsPerFold: 2,
      maxSummaryChars: 4000,
    },
  }))
  // 构造 4 个完整工具轮，保留最近 1 轮后仍有可折叠区间。
  let seq = 0
  const events = new Map()
  const nodes = []
  const append = (type, data) => { seq += 1; const event = { seq, type, data }; events.set(seq, event); nodes.push(seq); return event }
  append('user/message', { role: 'user', content: [{ type: 'text', text: '开始' }] })
  for (let r = 1; r <= 4; r += 1) {
    const callId = `call-${r}`
    append('assistant/message', { turn: 1, step: r, message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'pwsh', arguments: '{"command":"npm test"}' }] } })
    append('tool/result', { turn: 1, step: r, message: { role: 'tool', toolCallId: callId, source: { callId }, content: [{ type: 'text', text: `output ${r} ` + 'x'.repeat(6000) }] } })
  }
  const session = {
    id: 'notice-session',
    header: { origin: 'user' },
    surface: { nodes },
    eventAt: (s) => events.get(s),
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
    snapshotEvents: () => [...events.values()],
  }
  const agent = { id: 'notice-agent', status: 'running', session }
  for (const listener of listeners.get('agent/status') || []) listener({ agent, status: 'running' })
  llm.stream({ sessionId: session.id, messages: [{ role: 'user', content: [{ type: 'text', text: '继续' }] }] })
  assert.equal(calls.length, 1)
  const messages = calls[0].messages
  assert.equal(messages.length, 2)
  assert.equal(messages[1].source.kind, 'frugal-fold-notice')
  assert.match(messages[1].content[0].text, /startSeq=/)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
