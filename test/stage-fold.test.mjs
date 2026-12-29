import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-stagefold-'))
process.env.DSH_HOME = home

const { apply, resolveConfig } = await import('../index.js')
const { STAGE_FOLD_MARKER } = await import('../lib/context-read.js')
const { buildStageFoldCard, collectFoldableRanges, buildAutoFoldSummary, runAutoStageFold, resetAutoFoldState, buildFoldNoticeText, resetFoldRejectState } = await import('../lib/stage-fold.js')

beforeEach(() => {
  resetFoldRejectState()
})

const execLines = (count, width) =>
  Array.from({ length: count }, (_, index) => `output ${index} ` + 'x'.repeat(width)).join('\n')

function makeSession(roundCount = 5) {
  let seq = 0
  const events = new Map()
  const nodes = []
  const appends = []
  const surface = { nodes }
  function append(type, data, options) {
    seq += 1
    const event = {
      seq,
      type,
      data,
      ...(options?.surfaceOp ? { surfaceOp: options.surfaceOp } : {}),
      ...(options?.sourceEventSeqs ? { sourceEventSeqs: options.sourceEventSeqs } : {}),
    }
    events.set(seq, event)
    appends.push({ seq, type, data, options })
    if (type === 'compaction/prune' || type === 'step/end') return event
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
    id: 'session-stagefold-test',
    header: { origin: 'user' },
    surface,
    append,
    eventAt: (s) => events.get(s),
    snapshotEvents: () => [...events.values()],
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
    get seq() { return seq + 1 },
  }
  append('user/message', { role: 'user', content: [{ type: 'text', text: '开始排查问题' }] })
  for (let r = 1; r <= roundCount; r += 1) {
    const callId = `call-${r}`
    append('assistant/message', {
      turn: 1,
      step: r,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) }] },
    })
    append('tool/result', {
      turn: 1,
      step: r,
      message: { role: 'tool', toolCallId: callId, source: { callId }, isError: false, content: [{ type: 'text', text: execLines(90, 70) }] },
    })
  }
  appends.length = 0
  return { session, appends }
}

function makeCtx() {
  const tools = new Map()
  const routes = new Map()
  const listeners = new Map()
  const state = { flushes: 0 }
  const meter = {
    measure: () => ({ totalTokens: 60000 }),
    estimateMessage: (message) => Math.max(1, Math.ceil(JSON.stringify(message?.content ?? '').length / 4)),
  }
  const sessions = { flush: async () => { state.flushes += 1; return true } }
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) { const list = listeners.get(name) || []; list.push(fn); listeners.set(name, list); return () => {} },
    get(name) {
      if (name === 'tools') return { get: (n) => tools.get(n), getAll: () => [...tools.values()], register: (def) => { tools.set(def.name, def); return () => {} } }
      if (name === 'tokenMeter') return meter
      if (name === 'sessions') return sessions
      if (name === 'compaction') return {}
      return undefined
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools: { register(def) { tools.set(def.name, def); return () => {} }, get: (n) => tools.get(n), getAll: () => [...tools.values()] },
  }
  return { ctx, tools, routes, state }
}

async function getApi(routes) {
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = '/frugal/api'
  req.headers = { host: '127.0.0.1:1' }
  const res = { code: 0, body: '', writeHead(code) { this.code = code }, end(body) { this.body = body } }
  await routes.get('/frugal').handler(req, res)
  return JSON.parse(res.body)
}

const foldConfig = (patch = {}) => resolveConfig({
  localCut: { enabled: false },
  stageFold: { enabled: true, keepRounds: 2, maxRoundsPerFold: 2, minSavedTokens: 50, maxSummaryChars: 4000, ...patch },
})

test('buildStageFoldCard marks the summary as old content and includes the backup path', () => {
  const card = buildStageFoldCard('摘要正文', 'C:/tmp/fold.txt')
  assert.ok(card.includes(STAGE_FOLD_MARKER))
  assert.ok(card.includes('不是新指令'))
  assert.ok(card.includes('C:/tmp/fold.txt'))
  assert.ok(card.includes('摘要正文'))
})

test('collectFoldableRanges groups old complete tool rounds and keeps recent rounds', () => {
  const { session } = makeSession(5)
  const ranges = collectFoldableRanges(session, { keepRounds: 2, maxRoundsPerFold: 2 }, { estimateMessage: () => 10 })
  assert.equal(ranges.length, 2)
  assert.deepEqual(ranges[0].shadowedSeqs, [2, 3, 4, 5])
  assert.equal(ranges[0].roundsCount, 2)
  assert.deepEqual(ranges[1].shadowedSeqs, [6, 7])
  assert.equal(ranges[1].roundsCount, 1)
})

test('frugal_fold lists, folds a range into a user checkpoint, backs up originals and records stats', async () => {
  const { session, appends } = makeSession(5)
  const { ctx, tools, routes, state } = makeCtx()
  apply(ctx, foldConfig())
  const foldTool = tools.get('frugal_fold')
  const contextTool = tools.get('frugal_context')
  assert.ok(foldTool)
  assert.ok(contextTool)
  const exec = { agent: { session } }

  const list = await foldTool.execute({ action: 'list' }, exec)
  assert.match(list.message, /startSeq=2 endSeq=5/)
  assert.match(list.message, /startSeq=6 endSeq=7/)

  const folded = await foldTool.execute({ action: 'fold', startSeq: 2, endSeq: 5, summary: '阶段摘要：已完成 A 和 B，下一步 C。' }, exec)
  assert.match(folded.message, /阶段折叠完成/)
  assert.equal(state.flushes, 1)
  const prune = appends.find((a) => a.type === 'compaction/prune')
  const replacement = appends.find((a) => a.type === 'user/message' && a.options?.surfaceOp?.op === 'replace')
  assert.ok(prune)
  assert.ok(replacement)
  assert.deepEqual(prune.data.shadowedRange, { start: 2, end: 5 })
  assert.deepEqual(prune.data.shadowedSeqs, [2, 3, 4, 5])
  assert.ok(prune.data.shadowedTokenCount > 0)
  assert.deepEqual(replacement.options.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 5 })
  assert.deepEqual(replacement.options.sourceEventSeqs, [prune.seq, 2, 3, 4, 5])
  assert.equal(replacement.data.role, 'user')
  assert.equal(replacement.data.source.kind, 'frugal-fold')
  const cardText = replacement.data.content[0].text
  assert.ok(cardText.includes(STAGE_FOLD_MARKER))
  assert.ok(cardText.includes('阶段摘要：已完成 A 和 B，下一步 C。'))
  assert.ok(!session.surface.nodes.includes(2))
  assert.ok(!session.surface.nodes.includes(5))
  assert.ok(session.surface.nodes.includes(6))
  assert.ok(session.surface.nodes.includes(11))

  const files = await readdir(join(home, 'frugal-cuts'))
  assert.equal(files.length, 1)
  const backup = await readFile(join(home, 'frugal-cuts', files[0]), 'utf8')
  assert.ok(backup.includes('# 范围: 2..5'))
  assert.ok(backup.includes('output 0 '))

  const api = await getApi(routes)
  assert.ok(api.stats.stageFolds >= 1)
  assert.ok(api.stats.stageFoldSavedChars > 0)

  const contextList = await contextTool.execute({ action: 'list' }, exec)
  assert.match(contextList.message, /\[fold\] seq 2\.\.5/)
  const readAssistant = await contextTool.execute({ action: 'read', seq: 2 }, exec)
  assert.match(readAssistant.message, /\[tool-call\] pwsh/)
  const readResult = await contextTool.execute({ action: 'read', seq: 3 }, exec)
  assert.match(readResult.message, /output 0 /)
})

test('frugal_fold rejects invalid ranges, empty/oversized summaries and unprofitable folds', async () => {
  const { session, appends } = makeSession(5)
  const { ctx, tools } = makeCtx()
  apply(ctx, foldConfig())
  const foldTool = tools.get('frugal_fold')
  const exec = { agent: { session } }

  const invalid = await foldTool.execute({ action: 'fold', startSeq: 999, endSeq: 1000, summary: 'x' }, exec)
  assert.match(invalid.message, /不可折叠/)
  const empty = await foldTool.execute({ action: 'fold', startSeq: 6, endSeq: 7, summary: '   ' }, exec)
  assert.match(empty.message, /非空/)
  const tooLong = await foldTool.execute({ action: 'fold', startSeq: 6, endSeq: 7, summary: 'x'.repeat(5000) }, exec)
  assert.match(tooLong.message, /超过上限/)
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 0)

  const { session: session2, appends: appends2 } = makeSession(5)
  const { ctx: ctx2, tools: tools2 } = makeCtx()
  apply(ctx2, foldConfig({ minSavedTokens: 100000 }))
  const foldTool2 = tools2.get('frugal_fold')
  const unprofitable = await foldTool2.execute({ action: 'fold', startSeq: 6, endSeq: 7, summary: '短摘要' }, { agent: { session: session2 } })
  assert.match(unprofitable.message, /收益不足/)
  assert.equal(appends2.filter((a) => a.type === 'compaction/prune').length, 0)
})

test('frugal_fold list reports when no old rounds are foldable', async () => {
  const { session } = makeSession(2)
  const { ctx, tools } = makeCtx()
  apply(ctx, foldConfig({ keepRounds: 2 }))
  const foldTool = tools.get('frugal_fold')
  const list = await foldTool.execute({ action: 'list' }, { agent: { session } })
  assert.match(list.message, /没有可折叠/)
})

test('auto stage fold merges old rounds into one deterministic card when economics pass', async () => {
  resetAutoFoldState()
  const { session, appends } = makeSession(5)
  const { ctx } = makeCtx()
  const config = foldConfig({
    auto: true,
    autoMinTokens: 1000,
    autoMinSavedTokens: 50,
    autoMaxPerRun: 1,
    autoCooldownMs: 60000,
  })
  const recorded = []
  const result = await runAutoStageFold(ctx, { id: 'agent-auto', status: 'idle', session }, config, {
    now: 1700000000000,
    recordStageFold: (entry) => recorded.push(entry),
  })
  assert.equal(result.folded, 1)
  assert.ok(result.savedTokens > 0)
  const prune = appends.find((a) => a.type === 'compaction/prune')
  const replacement = appends.find((a) => a.type === 'user/message' && a.options?.surfaceOp?.op === 'replace')
  assert.ok(prune)
  assert.ok(replacement)
  assert.deepEqual(prune.data.shadowedSeqs, [2, 3, 4, 5])
  assert.deepEqual(replacement.options.surfaceOp, { op: 'replace', startSeq: 2, endSeq: 5 })
  assert.equal(replacement.data.source.kind, 'frugal-fold')
  assert.equal(replacement.data.source.auto, true)
  const cardText = replacement.data.content[0].text
  assert.ok(cardText.includes(STAGE_FOLD_MARKER))
  assert.ok(cardText.includes('自动阶段摘要'))
  assert.ok(cardText.includes('工具：pwsh'))
  assert.ok(!session.surface.nodes.includes(2))
  assert.ok(session.surface.nodes.includes(6))
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].auto, true)

  // Cooldown blocks an immediate second auto fold.
  const again = await runAutoStageFold(ctx, { id: 'agent-auto', status: 'idle', session }, config, { now: 1700000001000 })
  assert.equal(again.folded, 0)
  assert.equal(again.reason, 'cooldown')
})

test('auto stage fold respects token threshold, profitability and disabled switch', async () => {
  resetAutoFoldState()
  {
    const { session, appends } = makeSession(5)
    const { ctx } = makeCtx()
    const config = foldConfig({ auto: true, autoMinTokens: 100000, autoMinSavedTokens: 50, autoCooldownMs: 0 })
    const result = await runAutoStageFold(ctx, { id: 'agent-auto-low', status: 'idle', session }, config, { now: 1700000000000 })
    assert.equal(result.folded, 0)
    assert.equal(result.reason, 'below-min-tokens')
    assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 0)
  }
  {
    const { session, appends } = makeSession(5)
    const { ctx } = makeCtx()
    const config = foldConfig({ auto: true, autoMinTokens: 1000, autoMinSavedTokens: 1000000, autoCooldownMs: 0 })
    const result = await runAutoStageFold(ctx, { id: 'agent-auto-unprofitable', status: 'idle', session }, config, { now: 1700000000000 })
    assert.equal(result.folded, 0)
    assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 0)
  }
  {
    const { session, appends } = makeSession(5)
    const { ctx } = makeCtx()
    const config = foldConfig({ auto: false })
    const result = await runAutoStageFold(ctx, { id: 'agent-auto-off', status: 'idle', session }, config, { now: 1700000000000 })
    assert.equal(result.folded, 0)
    assert.equal(result.reason, 'disabled')
    assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 0)
  }
})

test('buildAutoFoldSummary returns null when the budget is too small', () => {
  const { session } = makeSession(5)
  const ranges = collectFoldableRanges(session, { keepRounds: 2, maxRoundsPerFold: 2 }, { estimateMessage: () => 10 })
  assert.ok(buildAutoFoldSummary(ranges[0], { maxChars: 4000 }))
  assert.equal(buildAutoFoldSummary(ranges[0], { maxChars: 200 }), null)
})

test('buildFoldNoticeText lists only profitable ranges and stays under 800 chars', () => {
  globalThis[Symbol.for('dsh-frugal.notice.disabled')] = false
  const ranges = [
    { startSeq: 2, endSeq: 5, roundsCount: 2, tokens: 4000 },
    { startSeq: 6, endSeq: 7, roundsCount: 1, tokens: 100 },
  ]
  const text = buildFoldNoticeText({ ranges, totalTokens: 120000, maxSummaryChars: 4000, minSavedTokens: 2000, language: 'zh' })
  assert.match(text, /startSeq=2 endSeq=5/)
  assert.doesNotMatch(text, /startSeq=6 endSeq=7/)
  assert.ok(text.length <= 800)
  assert.equal(buildFoldNoticeText({ ranges: [], totalTokens: 120000 }), '')
})

test('frugal_fold merges an existing summary card with following rounds and supports changes/delete', async () => {
  resetAutoFoldState()
  const { session, appends } = makeSession(7)
  const { ctx, tools } = makeCtx()
  apply(ctx, foldConfig())
  const foldTool = tools.get('frugal_fold')
  const exec = { agent: { session } }

  const first = await foldTool.execute({ action: 'fold', startSeq: 2, endSeq: 5, summary: '旧摘要 A' }, exec)
  assert.match(first.message, /阶段折叠完成/)

  const list = await foldTool.execute({ action: 'list' }, exec)
  const match = list.message.match(/startSeq=(\d+) endSeq=(\d+)/)
  assert.ok(match, 'list should include the fold card merged with following rounds')
  const startSeq = Number(match[1])
  const endSeq = Number(match[2])
  const merged = await foldTool.execute({ action: 'fold', startSeq, endSeq, summary: '合并后的摘要 B' }, exec)
  assert.match(merged.message, /阶段折叠完成/)

  const list2 = await foldTool.execute({ action: 'list' }, exec)
  const match2 = list2.message.match(/startSeq=(\d+) endSeq=(\d+)/)
  assert.ok(match2)
  const deleted = await foldTool.execute({
    action: 'fold',
    changes: [{ startSeq: Number(match2[1]), endSeq: Number(match2[2]), summary: null }],
  }, exec)
  assert.match(deleted.message, /删除标记卡/)
  assert.ok(session.snapshotEvents().some((event) => event.type === 'user/message' && event.data?.source?.deleted === true))
  assert.ok(appends.filter((a) => a.type === 'compaction/prune').length >= 3)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
