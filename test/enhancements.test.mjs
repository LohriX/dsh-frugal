import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-enhance-'))
process.env.DSH_HOME = home

const { apply } = await import('../index.js')

function makeHost(config) {
  const listeners = new Map()
  const routes = new Map()
  let commandHandler
  const saved = { value: null }
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) { listeners.set(name, fn); return () => {} },
    get(name) {
      if (name === 'configEditor') return { edit: async (_entry, change) => { saved.value = change({}, {}) } }
      return undefined
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register(def) { commandHandler = def.handler; return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register() { return () => {} } },
  }
  apply(ctx, config)
  return {
    saved,
    post: (exec, result) => listeners.get('tools/post-execute')(exec, result, async () => ({ kind: 'accept' })),
    command: (sessionId, rawInput) => commandHandler({ agent: { id: sessionId }, rawInput }),
    routes,
  }
}

function fakeResponse() {
  const res = { code: 0, body: '' }
  res.writeHead = (code) => { res.code = code }
  res.end = (text) => { res.body = text }
  return res
}

async function getApi(host) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = '/frugal/api'
  req.headers = { host: '127.0.0.1:1' }
  const res = fakeResponse()
  await host.routes.get('/frugal').handler(req, res)
  return JSON.parse(res.body)
}

const exec = (name, sessionId, callId, args) => ({
  name,
  callId,
  arguments: args,
  agent: { id: sessionId, session: { id: sessionId } },
})
const result = (text) => ({ isError: false, content: [{ type: 'text', text }] })
const lines = (count, width, prefix = 'line') =>
  Array.from({ length: count }, (_, index) => `${prefix} ${index} ` + 'x'.repeat(width)).join('\n')

test('readback-aware folding raises the threshold for the same session, tool and type', async () => {
  const host = makeHost({
    ingress: { enabled: false },
    folding: {
      enabled: true,
      structured: true,
      maxToolChars: 5000,
      headLines: 5,
      tailLines: 3,
      maxErrorLines: 2,
      exemptTools: ['read'],
      readbackAdaptive: true,
      readbackWindowSec: 300,
      readbackMaxBoost: 2,
    },
  })

  const first = await host.post(exec('pwsh', 's1', 'c1'), result(lines(120, 60)))
  assert.ok(first.content && first.content[0].text.includes('已折叠'))
  const spillFiles = await readdir(join(home, 'thrift-spill'))
  assert.equal(spillFiles.length, 1)
  const spillPath = join(home, 'thrift-spill', spillFiles[0])

  // read 是豁免折叠的工具，但读取落盘原文会记为一次回读。
  const read = await host.post(exec('read', 's1', 'r1', { path: spillPath }), result('full'))
  assert.equal(read.content, undefined)

  // 1 次回读 → 默认最多 2 倍的一半提升 → 阈值 5000 * 1.5 = 7500。
  const middle = lines(100, 55) // ~6600 字符
  const notFolded = await host.post(exec('pwsh', 's1', 'c2'), result(middle))
  assert.equal(notFolded.content, undefined, 'one readback should raise the threshold above 6600 chars')

  // 不同会话不受影响：仍按 5000 字符折叠。
  const otherSession = await host.post(exec('pwsh', 's2', 'c3'), result(middle))
  assert.ok(otherSession.content && otherSession.content[0].text.includes('已折叠'))

  // 第 2 次回读 → 完整 2 倍 → 阈值 10000。
  const readAgain = await host.post(exec('read', 's1', 'r2', { path: spillPath }), result('full'))
  assert.equal(readAgain.content, undefined)
  const belowFullBoost = await host.post(exec('pwsh', 's1', 'c4'), result(lines(100, 80))) // ~9100 字符
  assert.equal(belowFullBoost.content, undefined, 'two readbacks should raise the threshold to 10000 chars')

  // 超过上调后的阈值仍然正常折叠，并计入 boosted。
  const aboveFullBoost = await host.post(exec('pwsh', 's1', 'c5'), result(lines(150, 80))) // ~16000 字符
  assert.ok(aboveFullBoost.content && aboveFullBoost.content[0].text.includes('已折叠'))

  const api = await getApi(host)
  assert.equal(api.settings.folding.readbackAdaptive, true)
  assert.ok(api.stats.boosted >= 1)
})

test('session pause keeps tool output intact and resume restores folding', async () => {
  const host = makeHost({
    folding: {
      enabled: true,
      structured: true,
      maxToolChars: 1500,
      headLines: 4,
      tailLines: 2,
      maxErrorLines: 2,
      exemptTools: ['read'],
      readbackAdaptive: false,
    },
  })
  const big = lines(80, 60)

  const paused = await host.command('p1', 'pause')
  assert.equal(paused.kind, 'success')
  assert.match(paused.text, /暂停/)

  const whilePaused = await host.post(exec('pwsh', 'p1', 'x1'), result(big))
  assert.equal(whilePaused.content, undefined, 'paused session must not fold')

  const other = await host.post(exec('pwsh', 'p2', 'x2'), result(big))
  assert.ok(other.content && other.content[0].text.includes('已折叠'), 'other sessions keep folding')

  const status = await host.command('p1', '')
  assert.match(status.text, /已暂停/)

  const resumed = await host.command('p1', 'resume')
  assert.equal(resumed.kind, 'success')
  const afterResume = await host.post(exec('pwsh', 'p1', 'x3'), result(big))
  assert.ok(afterResume.content && afterResume.content[0].text.includes('已折叠'))

  await host.command('p1', 'pause')
  const reset = await host.command('p1', 'reset')
  assert.equal(reset.kind, 'success')
  const afterReset = await host.post(exec('pwsh', 'p1', 'x4'), result(big))
  assert.ok(afterReset.content && afterReset.content[0].text.includes('已折叠'), 'reset also clears pause')
})

test('readback adaptive settings normalize and persist through the API', async () => {
  const host = makeHost({})
  const initial = await getApi(host)
  assert.equal(initial.settings.folding.readbackAdaptive, true)
  assert.equal(initial.settings.folding.readbackWindowSec, 300)
  assert.equal(initial.settings.folding.readbackMaxBoost, 2)

  // 通过 POST 接口写入新值并交给 configEditor。
  const req = new EventEmitter()
  req.method = 'POST'
  req.url = '/frugal/api'
  req.headers = { host: '127.0.0.1:1' }
  req.destroy = () => {}
  const res = fakeResponse()
  const pending = host.routes.get('/frugal').handler(req, res)
  req.emit('data', Buffer.from(JSON.stringify({ settings: {
    folding: { readbackAdaptive: false, readbackWindowSec: 60, readbackMaxBoost: 3 },
  } }), 'utf8'))
  req.emit('end')
  await pending
  assert.equal(res.code, 200)
  assert.equal(host.saved.value.folding.readbackAdaptive, false)
  assert.equal(host.saved.value.folding.readbackWindowSec, 60)
  assert.equal(host.saved.value.folding.readbackMaxBoost, 3)
  assert.ok(host.saved.value.folding.readbackMaxBoost <= 4)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
