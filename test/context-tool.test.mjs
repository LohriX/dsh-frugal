import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-context-'))
process.env.DSH_HOME = home

const { apply, resolveConfig } = await import('../index.js')
const { writeOfficialSummaryBackup } = await import('../lib/context-read.js')
const { sha256Hex } = await import('../lib/shadow.js')

function makeSession() {
  const events = [
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '开始' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'pwsh', arguments: '{"command":"npm test"}' }] } } },
    { seq: 3, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', source: { callId: 'call-1' }, content: [{ type: 'text', text: 'ORIGINAL-CONTENT-123 ' + 'x'.repeat(3000) }] } } },
    { seq: 4, type: 'compaction/prune', data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3], shadowedTokenCount: 100 } },
    { seq: 5, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', source: { callId: 'call-1' }, content: [{ type: 'text', text: '[dsh-frugal 原地小切] 旧工具结果已压缩' }] } }, surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] },
    { seq: 6, type: 'compaction/summary', data: { compactionId: 'cmp-1', summary: '官方摘要：关键结论是 XYZ', shadowedRange: { start: 2, end: 3 }, shadowedSeqs: [2, 3], shadowedTokenCount: 500, provider: 'deepseek', model: 'deepseek-chat' } },
    { seq: 7, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '官方压缩摘要：关键结论是 XYZ' }] }, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [6, 2, 3] },
  ]
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  return {
    id: 'session-context-test',
    header: { origin: 'user' },
    surface: { nodes: [1, 5, 7] },
    eventAt: (seq) => bySeq.get(seq),
    snapshotEvents: () => events,
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
  }
}

function makeCtx() {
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
  return { ctx, tools, routes, listeners }
}

test('frugal_context lists and reads cut originals, official summaries and backups', async () => {
  const session = makeSession()
  const { ctx, tools } = makeCtx()
  apply(ctx, resolveConfig({ localCut: { enabled: false }, stageFold: { enabled: false } }))
  const tool = tools.get('frugal_context')
  assert.ok(tool)
  const exec = { agent: { session } }

  const list = await tool.execute({ action: 'list' }, exec)
  assert.match(list.message, /seq 3/)
  assert.match(list.message, /compactionId=cmp-1/)

  const readSeq = await tool.execute({ action: 'read', seq: 3 }, exec)
  assert.match(readSeq.message, /ORIGINAL-CONTENT-123/)

  const readOfficial = await tool.execute({ action: 'read', compactionId: 'cmp-1' }, exec)
  assert.match(readOfficial.message, /官方摘要：关键结论是 XYZ/)
  assert.match(readOfficial.message, /\[2, 3\]/)

  const found = await tool.execute({ action: 'find', query: 'ORIGINAL-CONTENT-123' }, exec)
  assert.match(found.message, /seq 3/)

  const backupPath = join(home, 'frugal-cuts', 'manual-backup.txt')
  await mkdir(join(home, 'frugal-cuts'), { recursive: true })
  await writeFile(backupPath, 'BACKUP-CONTENT-456', 'utf8')
  const readBackup = await tool.execute({ action: 'read', path: backupPath }, exec)
  assert.match(readBackup.message, /BACKUP-CONTENT-456/)

  const outside = await tool.execute({ action: 'read', path: join(home, 'outside.txt') }, exec)
  assert.match(outside.message, /只能读取/)
})

test('official compaction summaries are backed up on session/event', async () => {
  const session = makeSession()
  const { ctx, listeners } = makeCtx()
  apply(ctx, resolveConfig({ localCut: { enabled: false }, stageFold: { enabled: false } }))
  const summaryEvent = session.snapshotEvents().find((event) => event.type === 'compaction/summary')
  const handler = (listeners.get('session/event') || [])[0]
  assert.equal(typeof handler, 'function')
  handler(session, summaryEvent)
  await new Promise((resolve) => setTimeout(resolve, 30))
  const file = join(home, 'frugal-cuts', 'official-cmp-1.json')
  const data = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(data.compactionId, 'cmp-1')
  assert.equal(data.sessionId, 'session-context-test')
  assert.match(data.summary, /官方摘要/)
})

test('frugal_context lists and reads whole-turn cut cards', async () => {
  const events = [
    { seq: 1, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '开始' }] } },
    { seq: 2, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'pwsh', arguments: '{"command":"npm test"}' }] } } },
    { seq: 3, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', source: { callId: 'call-1' }, content: [{ type: 'text', text: 'WHOLE-TURN-ORIGINAL ' + 'y'.repeat(3000) }] } } },
    { seq: 4, type: 'compaction/prune', data: { shadowedRange: { start: 2, end: 3 }, shadowedSeqs: [2, 3], shadowedTokenCount: 200 } },
    { seq: 5, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '[dsh-frugal 原地小切] 旧工具轮已压缩为卡片' }], source: { kind: 'frugal-cut' } }, surfaceOp: { op: 'replace', startSeq: 2, endSeq: 3 }, sourceEventSeqs: [4, 2, 3] },
  ]
  const bySeq = new Map(events.map((event) => [event.seq, event]))
  const session = {
    id: 'session-whole-turn-test',
    header: { origin: 'user' },
    surface: { nodes: [1, 5] },
    eventAt: (seq) => bySeq.get(seq),
    snapshotEvents: () => events,
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
  }
  const { ctx, tools } = makeCtx()
  apply(ctx, resolveConfig({ localCut: { enabled: false }, stageFold: { enabled: false } }))
  const tool = tools.get('frugal_context')
  const exec = { agent: { session } }

  const list = await tool.execute({ action: 'list' }, exec)
  assert.match(list.message, /\[cut\] seq 2\.\.3（整轮，2 个旧事件/)
  const readAssistant = await tool.execute({ action: 'read', seq: 2 }, exec)
  assert.match(readAssistant.message, /\[tool-call\] pwsh/)
  const readResult = await tool.execute({ action: 'read', seq: 3 }, exec)
  assert.match(readResult.message, /WHOLE-TURN-ORIGINAL/)
  const found = await tool.execute({ action: 'find', query: 'WHOLE-TURN-ORIGINAL' }, exec)
  assert.match(found.message, /seq 3/)
})

test('frugal_context lists and reads ingress spill originals by callId and path', async () => {
  const session = {
    id: 'session-ingress-test',
    header: { origin: 'user' },
    surface: { nodes: [] },
    eventAt: () => undefined,
    snapshotEvents: () => [],
    deriveEventMessage: () => undefined,
  }
  const { ctx, tools } = makeCtx()
  apply(ctx, resolveConfig({ localCut: { enabled: false }, stageFold: { enabled: false } }))
  const tool = tools.get('frugal_context')
  const exec = { agent: { session } }
  const dir = join(home, 'thrift-spill')
  await mkdir(dir, { recursive: true })
  const spillPath = join(dir, '123-call_ingress_test.txt')
  const fullText = 'INGRESS-ORIGINAL ' + 'z'.repeat(500)
  await writeFile(spillPath, fullText, 'utf8')
  await writeFile(`${spillPath}.meta.json`, JSON.stringify({
    kind: 'ingress',
    callId: 'call_ingress_test',
    sessionId: 'session-ingress-test',
    tool: 'ops_bash',
    spillSha256: sha256Hex(fullText),
    spillLength: fullText.length,
  }), 'utf8')

  const list = await tool.execute({ action: 'list' }, exec)
  assert.match(list.message, /ingress:call_ingress_test/)

  const byRef = await tool.execute({ action: 'read', ref: 'ingress:call_ingress_test' }, exec)
  assert.match(byRef.message, /INGRESS-ORIGINAL/)

  const byPath = await tool.execute({ action: 'read', path: spillPath }, exec)
  assert.match(byPath.message, /INGRESS-ORIGINAL/)

  const found = await tool.execute({ action: 'find', query: 'INGRESS-ORIGINAL' }, exec)
  assert.match(found.message, /ingress:call_ingress_test/)

  const missing = await tool.execute({ action: 'read', ref: 'ingress:call_missing' }, exec)
  assert.match(missing.message, /没有找到/)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
