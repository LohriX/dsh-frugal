import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-ingress-'))
process.env.DSH_HOME = home

const { apply } = await import('../index.js')
const { buildIngressPreview, ingressDecision, resolveIngressConfig } = await import('../lib/ingress.js')

const routes = new Map()
const tools = new Map()
const commands = new Map()

function makeHost(config = {}) {
  const listeners = new Map()
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) { listeners.set(name, fn); return () => {} },
    get(name) {
      if (name === 'configEditor') return { edit: async () => {} }
      return undefined
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register(definition) { commands.set(definition.name, definition); return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register(definition) { tools.set(definition.name, definition); return () => {} } },
  }
  apply(ctx, config)
  return {
    post: (exec, result) => listeners.get('tools/post-execute')(exec, result, async () => ({ kind: 'accept' })),
    emit: (name, ...args) => listeners.get(name)?.(...args),
  }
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
const lines = (count, width) => Array.from({ length: count }, (_, i) => `line ${i} ` + 'x'.repeat(width)).join('\n')

test('buildIngressPreview keeps a short preview with spill pointer and rejects tiny budgets', () => {
  const text = lines(200, 80)
  const preview = buildIngressPreview(text, { previewChars: 4000, spillPath: 'C:/tmp/spill.txt', toolName: 'pwsh' })
  assert.ok(preview)
  assert.ok(preview.text.length <= 4000)
  assert.ok(preview.text.includes('C:/tmp/spill.txt'))
  assert.ok(preview.text.includes('已折叠'))
  assert.ok(preview.savedChars > 0)
  const tiny = buildIngressPreview(text, { previewChars: 400, spillPath: 'C:/tmp/spill.txt' })
  assert.ok(tiny && tiny.text.length <= 400)
})

test('ingressDecision applies read and large thresholds and skips exempt tools', () => {
  const ingress = resolveIngressConfig({})
  // 动态模式：冷启动阈值约 880 token（约 2640 字符），不再叠加 4K token 下限。
  assert.equal(ingressDecision(ingress, 'pwsh', 1000), null)
  assert.equal(ingressDecision(ingress, 'pwsh', 10000).reason, 'size')
  assert.equal(ingressDecision(ingress, 'read', 20000), null)
  assert.equal(ingressDecision(ingress, 'read', 40000).reason, 'read')
  assert.equal(ingressDecision(ingress, 'pwsh', 300000).reason, 'large')
  assert.equal(ingressDecision(ingress, 'edit', 500000), null)
  assert.equal(ingressDecision(ingress, 'read', 500000, { readingSpill: true }), null)
  // 错误结果走独立的 8K token 下限，超大错误仍按 large 归档。
  assert.equal(ingressDecision(ingress, 'pwsh', 10000, { isError: true }), null)
  assert.equal(ingressDecision(ingress, 'pwsh', 30000, { isError: true }).reason, 'error')
  assert.equal(ingressDecision(ingress, 'pwsh', 500000, { isError: true }).reason, 'large')
})

test('L1 ingress archives large tool output into a short preview and keeps the full original spilled', async () => {
  const h = makeHost({ folding: { enabled: true, structured: true, maxToolChars: 12000, exemptTools: [] } })
  const original = lines(200, 80)
  const decision = await h.post(exec('ingress-agent', 'big-1'), result(original))
  assert.ok(decision.content)
  const text = decision.content[0].text
  assert.ok(text.length <= 4000, `preview should stay short, got ${text.length}`)
  assert.ok(text.includes('已折叠'))
  const match = text.match(/([A-Za-z]:[\\/][^\s，]+thrift-spill[\\/][^\s，]+\.txt)/)
  assert.ok(match, 'preview must include the spill path')
  const spilled = await readFile(match[1], 'utf8')
  assert.ok(spilled.includes('line 199 '))
  const api = await get('/frugal/api?session=ingress-agent')
  assert.ok(api.json.stats.session.folds >= 1)
  assert.ok(api.json.stats.session.savedChars > 0)
})

test('L1 ingress archives large read output even when read is in folding.exemptTools', async () => {
  const h = makeHost({ folding: { enabled: true, structured: true, maxToolChars: 12000, exemptTools: ['read'] } })
  const small = await h.post(exec('read-agent', 'r-small', 'read'), result('short file'))
  assert.equal(small.content, undefined)
  const big = await h.post(exec('read-agent', 'r-big', 'read'), result(lines(500, 80)))
  assert.ok(big.content)
  assert.ok(big.content[0].text.length <= 4000)
  assert.ok(big.content[0].text.includes('已折叠'))
})

test('L1 ingress skips reading a spill file and respects the task-mode folding floor', async () => {
  const h = makeHost({ mode: 'task', ingress: { dynamic: false }, folding: { enabled: true, structured: true, maxToolChars: 20000, exemptTools: [] } })
  const belowFloor = await h.post(exec('task-agent', 't-1'), result(lines(150, 80)))
  assert.equal(belowFloor.content, undefined, 'task mode floor 20000 must not be undercut by ingress.minChars')
  const spillPath = join(home, 'thrift-spill', 'manual.txt')
  const reading = await h.post(exec('task-agent', 't-2', 'read', { arguments: { path: spillPath } }), result(lines(500, 80)))
  assert.equal(reading.content, undefined, 'reading a spill file must not be archived again')
})

test('L4 物理刹车：接近窗口上限时提前归档本不会归档的小输出', async () => {
  const h = makeHost({ policy: { windowTokens: 10000, outputReserveTokens: 1000 } })
  h.emit('session/event', { id: 'brake-agent' }, {
    type: 'assistant/message',
    data: { usage: { inputTokens: 9000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10 } },
  })
  const small = await h.post(exec('brake-agent', 'b-1'), result('x'.repeat(1500)))
  assert.ok(small.content, 'braking should archive output that would otherwise stay raw')
  assert.ok(small.content[0].text.includes('已折叠'))
})

test('真实用量计量与估计器通过 /frugal/api 暴露', async () => {
  const h = makeHost({})
  h.emit('session/event', { id: 'usage-agent' }, {
    type: 'assistant/message',
    data: { usage: { inputTokens: 100, cacheReadTokens: 900, cacheWriteTokens: 50, outputTokens: 20 } },
  })
  const api = await get('/frugal/api?session=usage-agent')
  assert.equal(api.json.usage.inputTokens, 100)
  assert.equal(api.json.usage.cacheReadTokens, 900)
  assert.equal(api.json.usage.cacheWriteTokens, 50)
  assert.equal(api.json.usage.outputTokens, 20)
  assert.equal(api.json.usage.steps, 1)
  assert.ok(api.json.estimators)
  assert.equal(typeof api.json.estimators.qOffload, 'number')
  assert.ok(api.json.braking)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
