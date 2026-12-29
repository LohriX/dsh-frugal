import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-deep-'))
process.env.DSH_HOME = home

const { apply, resolveConfig } = await import('../index.js')
const { archiveShadow, pruneShadow, shadowDir } = await import('../lib/shadow.js')
const { classifyToolOperation, resolveIngressConfig } = await import('../lib/ingress.js')
const { planLocalCutActions, runLocalCutMaintenance, recordOfficialCompaction, resetLocalCutState, buildRoundCard } = await import('../lib/local-cut.js')
const { collectFoldableRanges, runStageFold, resetFoldRejectState } = await import('../lib/stage-fold.js')
const { saveSessionState, loadSessionState, getSessionState, clearSessionState, preloadSessionStates } = await import('../lib/session-state.js')
const { preSlimCompactionInput, estimateCompactionTokens } = await import('../lib/compaction/summary.js')
const { decisionLogPath } = await import('../lib/util.js')

const execLines = (count, width) => Array.from({ length: count }, (_, i) => `output ${i} ` + 'x'.repeat(width)).join('\n')

function makeSession(roundCount = 5, overrides = {}) {
  let seq = 0
  const events = new Map()
  const nodes = []
  const appends = []
  const rounds = []
  const surface = { nodes }
  function append(type, data, options) {
    seq += 1
    const event = { seq, type, data }
    events.set(seq, event)
    appends.push({ seq, type, data, options })
    if (type === 'compaction/prune') return event
    if (options?.surfaceOp?.op === 'replace') {
      const start = nodes.indexOf(options.surfaceOp.startSeq)
      const end = nodes.indexOf(options.surfaceOp.endSeq)
      if (start < 0 || end < start) throw new Error('bad surface replace range')
      nodes.splice(start, end - start + 1, seq)
    } else {
      nodes.push(seq)
    }
    return event
  }
  const session = {
    id: 'session-deep-test',
    header: { origin: 'user' },
    surface,
    append,
    eventAt: (s) => events.get(s),
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
    snapshotEvents: () => [...events.values()],
  }
  const seed = (type, data) => {
    seq += 1
    const event = { seq, type, data }
    events.set(seq, event)
    nodes.push(seq)
    return event
  }
  seed('user/message', { role: 'user', content: [{ type: 'text', text: '请开始排查问题' }] })
  for (let r = 1; r <= roundCount; r += 1) {
    const custom = overrides[r] || {}
    const callId = `call-${r}`
    const assistant = seed('assistant/message', {
      turn: r,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: custom.name || 'pwsh', arguments: custom.arguments || JSON.stringify({ command: 'npm test' }) }] },
    })
    const text = custom.text || execLines(custom.lines || 90, 70)
    const message = { role: 'tool', toolCallId: callId, source: { callId }, isError: custom.isError === true, content: custom.content || [{ type: 'text', text }] }
    const resultEvent = seed('tool/result', { turn: r, step: 1, message })
    rounds.push({ index: r, callId, assistantSeq: assistant.seq, resultSeq: resultEvent.seq, text })
  }
  return { session, appends, rounds, events }
}

function makeCtx({ tokenMeter, sessions, compaction = {}, tools } = {}) {
  const listeners = new Map()
  const routes = new Map()
  const registeredTools = new Map()
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) { const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list); return () => {} },
    get(name) {
      if (name === 'tokenMeter') return tokenMeter
      if (name === 'sessions') return sessions
      if (name === 'compaction') return compaction
      if (name === 'tools') return tools || { get: (n) => registeredTools.get(n), register: (def) => { registeredTools.set(def.name, def); return () => {} }, getAll: () => [...registeredTools.values()] }
      return undefined
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register(def) { registeredTools.set(def.name, def); return () => {} }, get: (n) => registeredTools.get(n) },
  }
  return { ctx, listeners, routes, registeredTools }
}

function makeMeter(totalTokens = 50000) {
  return {
    measure: () => ({ totalTokens }),
    estimateMessage: (message) => Math.max(1, Math.ceil(JSON.stringify(message?.content ?? '').length / 4)),
  }
}

beforeEach(() => {
  resetFoldRejectState()
  resetLocalCutState()
})

test('pruneShadow enforces retention, maxFiles and cleans orphan sidecars', async () => {
  const dir = shadowDir()
  await mkdir(dir, { recursive: true })
  const oldPath = join(dir, 'a'.repeat(64) + '.txt')
  const recentPath = join(dir, 'b'.repeat(64) + '.txt')
  const orphanJson = join(dir, 'c'.repeat(64) + '.json')
  await writeFile(oldPath, 'old', 'utf8')
  await writeFile(recentPath, 'recent', 'utf8')
  await writeFile(oldPath + '.json', '{}', 'utf8')
  await writeFile(orphanJson, '{}', 'utf8')
  const past = new Date(Date.now() - 10 * 86400000)
  await utimes(oldPath, past, past)
  const result = await pruneShadow({ retentionDays: 7, maxFiles: 500, maxBytes: 0 })
  assert.ok(result.removed >= 1)
  await assert.rejects(readFile(oldPath))
  await assert.rejects(readFile(oldPath + '.json'))
  await assert.rejects(readFile(orphanJson))
  assert.equal(await readFile(recentPath, 'utf8'), 'recent')
})

test('classifyToolOperation recognizes read, metadata and PTC read-only calls', () => {
  assert.equal(classifyToolOperation({ name: 'read' }, {}).isRead, true)
  assert.equal(classifyToolOperation({ name: 'custom' }, { presentationMeta: { liveCompact: { ingress: 'read' } } }).isRead, true)
  assert.equal(classifyToolOperation({ name: 'custom' }, { presentationMeta: { toolOperation: { operation: 'read', mutates: false, resultKind: 'content' } } }).isRead, true)
  assert.equal(classifyToolOperation({ name: 'run_code', arguments: JSON.stringify({ calls: [{ name: 'read' }, { name: 'grep' }] }) }, {}).isRead, true)
  assert.equal(classifyToolOperation({ name: 'run_code', arguments: JSON.stringify({ calls: [{ name: 'read' }, { name: 'write' }] }) }, {}).isRead, false)
  assert.equal(classifyToolOperation({ name: 'pwsh' }, {}).isRead, false)
})

test('L2 chunking, pointer-only, bigGate, keepRoundTokens, turnEndMinGain and cooldown', async () => {
  const { session } = makeSession(5)
  const meter = makeMeter(50000)
  const base = resolveConfig({ localCut: { enabled: true, keepRounds: 2, minTokens: 1000, minResultChars: 2000, maxCardChars: 900, minSavedChars: 800, maxPerRun: 10, chunkMin: 0, chunkMax: 1, keepRoundTokens: 0, bigGate: 10000000 } }).localCut
  const perRound = planLocalCutActions(session, base, meter)
  assert.equal(perRound.length, 3, 'chunkMax=1 should produce one action per eligible round')
  const chunked = planLocalCutActions(session, { ...base, chunkMax: 4000 }, meter)
  assert.ok(chunked.length < perRound.length, 'larger chunkMax should merge rounds into fewer actions')
  const pointer = planLocalCutActions(session, { ...base, pointerTokens: 100 }, meter)
  assert.equal(pointer[0].pointerOnly, true)
  const pointerCard = buildRoundCard(pointer[0], { backupPath: 'C:/tmp/x.txt', pointerOnly: true, maxCardChars: 900, minSavedChars: 800 })
  assert.ok(pointerCard && pointerCard.text.includes('仅保留指针'))
  assert.equal(planLocalCutActions(session, { ...base, bigGate: 1000 }, meter).length, 0)
  const keepTokens = planLocalCutActions(session, { ...base, keepRoundTokens: 5000 }, meter)
  assert.ok(keepTokens.length < perRound.length, 'keepRoundTokens should retain more recent rounds')
  const { ctx } = makeCtx({ tokenMeter: meter, sessions: { flush: async () => true }, compaction: {} })
  const agent = { id: 'a', status: 'idle', session }
  const gain = await runLocalCutMaintenance(ctx, agent, { localCut: { ...base, turnEndMinGain: 1000000 } }, { now: 1000 })
  assert.equal(gain.reason, 'below-turn-end-gain')
  recordOfficialCompaction(session.id, 2000)
  const cooldown = await runLocalCutMaintenance(ctx, agent, { localCut: { ...base, cooldownMs: 60000 } }, { now: 3000 })
  assert.equal(cooldown.reason, 'cooldown')
})

test('L3 group ids, start_id, todo protection, correction/override and rejection cooldown', async () => {
  const meter = makeMeter(50000)
  const { ctx, registeredTools } = makeCtx({ tokenMeter: meter, sessions: { flush: async () => true } })
  apply(ctx, resolveConfig({ localCut: { enabled: false }, stageFold: { enabled: true, keepRounds: 2, maxRoundsPerFold: 2, minSavedTokens: 50, maxSummaryChars: 4000 } }))
  const tool = registeredTools.get('frugal_fold')
  const { session } = makeSession(7, { 3: { text: 'todo:\n- [ ] 未完成的迁移\n- [x] 已完成项\n' + 'x'.repeat(3000) } })
  const exec = { agent: { id: 'a', turn: 1, status: 'idle', session } }
  const list = await tool.execute({ action: 'list' }, exec)
  assert.match(list.message, /id=r000001/)
  assert.match(list.message, /openTodos=1/)
  const ranges = collectFoldableRanges(session, { keepRounds: 2, maxRoundsPerFold: 2 }, meter)
  const todoRange = ranges.find((range) => range.openTodos?.length > 0)
  assert.ok(todoRange)
  const rejected = await tool.execute({ action: 'fold', startSeq: todoRange.startSeq, endSeq: todoRange.endSeq, summary: '没有保留待办' }, exec)
  assert.match(rejected.message, /未完成待办/)
  const accepted = await tool.execute({ action: 'fold', startSeq: todoRange.startSeq, endSeq: todoRange.endSeq, summary: '保留待办：未完成的迁移' }, exec)
  assert.match(accepted.message, /阶段折叠完成/)

  // 独立摘要卡：correction 追加更正，override 原位改写。
  resetFoldRejectState()
  const { session: session2 } = makeSession(5)
  const exec2 = { agent: { id: 'b', turn: 1, status: 'idle', session: session2 } }
  const ranges2 = collectFoldableRanges(session2, { keepRounds: 2, maxRoundsPerFold: 1 }, meter)
  const lastRange = ranges2[ranges2.length - 1]
  const folded = await tool.execute({ action: 'fold', startSeq: lastRange.startSeq, endSeq: lastRange.endSeq, summary: '初始摘要' }, exec2)
  assert.match(folded.message, /阶段折叠完成/)
  const after = collectFoldableRanges(session2, { keepRounds: 2, maxRoundsPerFold: 1 }, meter)
  const cardRange = after.find((range) => range.summaryCards.length === 1 && range.shadowedSeqs.length === 1)
  assert.ok(cardRange, 'standalone summary card should be listed')
  const corrected = await tool.execute({ action: 'fold', changes: [{ startSeq: cardRange.startSeq, endSeq: cardRange.endSeq, summary: '补充更正', correction: true }] }, exec2)
  assert.match(corrected.message, /更正后的摘要卡/)
  const afterCorrection = collectFoldableRanges(session2, { keepRounds: 2, maxRoundsPerFold: 1 }, meter)
  const cardRange2 = afterCorrection.find((range) => range.summaryCards.length === 1 && range.shadowedSeqs.length === 1)
  assert.ok(cardRange2)
  const overridden = await tool.execute({ action: 'fold', changes: [{ startSeq: cardRange2.startSeq, endSeq: cardRange2.endSeq, summary: '完全改写', override: true }] }, exec2)
  assert.match(overridden.message, /覆盖后的摘要卡/)
  // 连续两次拒绝后本轮冷却。
  resetFoldRejectState()
  const bad1 = await tool.execute({ action: 'fold', startSeq: 99999, endSeq: 99999, summary: 'x' }, exec2)
  assert.match(bad1.message, /不可折叠/)
  const bad2 = await tool.execute({ action: 'fold', startSeq: 99999, endSeq: 99999, summary: 'x' }, exec2)
  assert.match(bad2.message, /不可折叠/)
  const blocked = await tool.execute({ action: 'fold', startSeq: 99999, endSeq: 99999, summary: 'x' }, exec2)
  assert.match(blocked.message, /本轮已拒绝两次折叠/)
})

test('session state persists across reloads and preloads', async () => {
  await saveSessionState('persist-session', { mode: 'strict', paused: true, budget: 123 })
  assert.equal(getSessionState('persist-session').mode, 'strict')
  clearSessionState('persist-session')
  assert.deepEqual(getSessionState('persist-session'), {})
  await preloadSessionStates()
  const loaded = await loadSessionState('persist-session')
  assert.equal(loaded.mode, 'strict')
  assert.equal(loaded.paused, true)
  assert.equal(loaded.budget, 123)
})

test('preSlimCompactionInput reduces oversized input and keeps head/tail', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '任务开始' }] },
    ...Array.from({ length: 20 }, (_, i) => ({ role: 'tool', content: [{ type: 'text', text: `tool ${i} ` + 'x'.repeat(2000) }] })),
    { role: 'user', content: [{ type: 'text', text: '最后的问题' }] },
  ]
  const input = { messages }
  assert.ok(estimateCompactionTokens(input) > 10000)
  const slim = preSlimCompactionInput(input, 5000)
  assert.ok(estimateCompactionTokens(slim) <= 5000)
  assert.equal(slim.messages[0].content[0].text, '任务开始')
  assert.equal(slim.messages[slim.messages.length - 1].content[0].text, '最后的问题')
})

test('L1 ingress writes a preview binding and decision log', async () => {
  const { ctx, listeners } = makeCtx({ tokenMeter: makeMeter(50000), sessions: { flush: async () => true } })
  apply(ctx, resolveConfig({ folding: { enabled: false }, localCut: { enabled: false }, stageFold: { enabled: false }, ingress: { enabled: true, dynamic: false, minChars: 1000, previewChars: 4000 } }))
  const post = listeners.get('tools/post-execute')[0]
  const result = await post(
    { name: 'pwsh', callId: 'deep-1', agent: { id: 'deep-agent', session: { id: 'deep-agent' } } },
    { isError: false, content: [{ type: 'text', text: execLines(200, 80) }] },
    async () => ({ kind: 'accept' }),
  )
  assert.ok(result.content)
  const text = result.content[0].text
  const match = text.match(/([A-Za-z]:[\\/][^\s，]+thrift-spill[\\/][^\s，]+\.txt)/)
  assert.ok(match, 'preview should include spill path')
  const binding = JSON.parse(await readFile(match[1] + '.meta.json', 'utf8'))
  assert.equal(binding.kind, 'ingress')
  assert.equal(binding.previewSha256.length, 64)
  await new Promise((resolve) => setTimeout(resolve, 50))
  const log = await readFile(decisionLogPath(), 'utf8')
  assert.match(log, /"layer":"l1"/)
  assert.match(log, /"action":"archive"/)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
