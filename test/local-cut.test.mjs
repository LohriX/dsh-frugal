import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-cut-'))
process.env.DSH_HOME = home

const { apply, resolveConfig } = await import('../index.js')
const { buildLocalCutCard, collectLocalCutCandidates, runLocalCutMaintenance, LOCAL_CUT_MARKER } = await import('../lib/local-cut.js')

const execLines = (count, width) =>
  Array.from({ length: count }, (_, index) => `output ${index} ` + 'x'.repeat(width)).join('\n')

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
    id: 'session-cut-test',
    header: { origin: 'user' },
    surface,
    append,
    eventAt: (s) => events.get(s),
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
    snapshotEvents: () => [...events.values()],
  }

  // seed without recording in appends
  const seed = (type, data) => {
    const before = appends.length
    // direct construction avoids surface replacement handling for seed events
    seq += 1
    const event = { seq, type, data }
    events.set(seq, event)
    nodes.push(seq)
    appends.splice(before)
    return event
  }
  seed('user/message', { role: 'user', content: [{ type: 'text', text: '请开始排查问题' }] })
  for (let r = 1; r <= roundCount; r += 1) {
    const custom = overrides[r] || {}
    const callId = `call-${r}`
    const assistant = seed('assistant/message', {
      turn: r,
      step: 1,
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: custom.name || 'pwsh', arguments: custom.arguments || JSON.stringify({ command: 'npm test' }) }],
      },
    })
    const text = custom.text || execLines(custom.lines || 90, 70)
    const message = {
      role: 'tool',
      toolCallId: callId,
      source: { callId },
      isError: custom.isError === true,
      content: custom.content || [{ type: 'text', text }],
    }
    const resultEvent = seed('tool/result', { turn: r, step: 1, message })
    rounds.push({ index: r, callId, assistantSeq: assistant.seq, resultSeq: resultEvent.seq, text })
  }
  return { session, appends, rounds, events }
}

function makeCtx({ tokenMeter, sessions, compaction = {}, tools, configEditor } = {}) {
  const listeners = new Map()
  const routes = new Map()
  const registeredTools = new Map()
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) { listeners.set(name, fn); return () => {} },
    get(name) {
      if (name === 'configEditor') return configEditor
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

function recordingSessions() {
  const state = { flushed: 0 }
  return {
    state,
    service: { flush: async () => { state.flushed += 1; return true } },
  }
}

const cutConfig = (patch = {}) => resolveConfig({
  folding: { enabled: true, structured: true },
  localCut: {
    enabled: true,
    keepRounds: 2,
    minTokens: 1000,
    minResultChars: 2000,
    maxCardChars: 900,
    minSavedChars: 800,
    maxPerRun: 10,
    chunkMin: 0,
    chunkMax: 1,
    keepRoundTokens: 0,
    bigGate: 10000000,
    turnEndMinGain: 0,
    cooldownMs: 0,
    retentionDays: 7,
    maxFiles: 500,
    standDownForLiveCompact: true,
    ...patch,
  },
})

function makeAgent(session, status = 'idle') {
  return { id: 'agent-1', status, session }
}

test('buildLocalCutCard shrinks text with a marker and rejects already-cut text', () => {
  const text = execLines(120, 60)
  const card = buildLocalCutCard(text, { backupPath: 'C:/tmp/cut.txt', toolName: 'pwsh', maxCardChars: 900, minSavedChars: 800 })
  assert.ok(card)
  assert.ok(card.text.length <= 900)
  assert.ok(card.text.includes(LOCAL_CUT_MARKER))
  assert.ok(card.text.includes('C:/tmp/cut.txt'))
  assert.equal(card.savedChars, text.length - card.text.length)
  assert.equal(buildLocalCutCard(text, { backupPath: 'x', maxCardChars: 900, minSavedChars: 800, structured: false }).strategy, 'head-tail')
  assert.equal(buildLocalCutCard(card.text, { backupPath: 'x', maxCardChars: 900, minSavedChars: 10 }), null)
})

test('collectLocalCutCandidates keeps recent rounds and only returns text tool results from complete rounds', () => {
  const { session, rounds } = makeSession(5)
  const candidates = collectLocalCutCandidates(session, cutConfig().localCut)
  assert.deepEqual(candidates.map((c) => c.seq), rounds.slice(0, 3).map((r) => r.resultSeq))
  assert.equal(candidates.length, 3)
})

test('runLocalCutMaintenance replaces old tool rounds with whole-turn cards and writes backups', async () => {
  const { session, appends, rounds } = makeSession(5)
  const meter = makeMeter(50000)
  const sessions = recordingSessions()
  const { ctx } = makeCtx({ tokenMeter: meter, sessions: sessions.service })
  const recorded = []
  const result = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig(), {
    now: 1700000000000,
    recordCut: (entry) => recorded.push(entry),
  })
  assert.equal(result.cuts, 3)
  assert.ok(result.savedChars > 0)
  assert.equal(sessions.state.flushed, 1)
  assert.equal(appends.length, 6)
  const pruneEvents = appends.filter((a) => a.type === 'compaction/prune')
  const replacements = appends.filter((a) => a.type === 'user/message' && a.options?.surfaceOp?.op === 'replace')
  assert.equal(pruneEvents.length, 3)
  assert.equal(replacements.length, 3)

  for (let i = 0; i < 3; i += 1) {
    const prune = pruneEvents[i]
    const replace = replacements[i]
    const round = rounds[i]
    assert.deepEqual(prune.data.shadowedSeqs, [round.assistantSeq, round.resultSeq])
    assert.deepEqual(prune.data.shadowedRange, { start: round.assistantSeq, end: round.resultSeq })
    assert.ok(prune.data.shadowedTokenCount > 0)
    assert.deepEqual(replace.options.surfaceOp, { op: 'replace', startSeq: round.assistantSeq, endSeq: round.resultSeq })
    assert.deepEqual(replace.options.sourceEventSeqs, [prune.seq, round.assistantSeq, round.resultSeq])
    assert.equal(replace.data.role, 'user')
    assert.equal(replace.data.source.kind, 'frugal-cut')
    const cardText = replace.data.content[0].text
    assert.ok(cardText.includes(LOCAL_CUT_MARKER))
    assert.ok(cardText.includes('工具：pwsh'))
    assert.ok(cardText.length < rounds[i].text.length)
    assert.ok(cardText.length <= 900)
    assert.equal(cardText.includes('不是你的授权'), true)
    assert.ok(!session.surface.nodes.includes(round.assistantSeq))
    assert.ok(!session.surface.nodes.includes(round.resultSeq))
  }
  for (const round of rounds.slice(3)) {
    assert.ok(session.surface.nodes.includes(round.assistantSeq), 'recent rounds stay in the surface')
    assert.ok(session.surface.nodes.includes(round.resultSeq), 'recent rounds stay in the surface')
  }
  assert.equal(recorded.length, 3)
  assert.ok(recorded.every((entry) => entry.sessionId === 'session-cut-test'))
  assert.ok(recorded.every((entry) => entry.wholeTurn === true))

  const files = await readdir(join(home, 'frugal-cuts'))
  assert.equal(files.length, 3)
  const firstBackup = await readFile(join(home, 'frugal-cuts', files[0]), 'utf8')
  assert.ok(firstBackup.includes('output 0 '))
  assert.ok(firstBackup.includes('[tool-call] pwsh'))

  // Second pass: cards are user messages, so nothing is cut again.
  const second = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig(), { now: 1700000001000 })
  assert.equal(second.cuts, 0)
  assert.equal(appends.length, 6)
  assert.equal(sessions.state.flushed, 1)
})

test('wholeTurn=false keeps the per-result replacement protocol', async () => {
  const { session, appends, rounds } = makeSession(5)
  const meter = makeMeter(50000)
  const sessions = recordingSessions()
  const { ctx } = makeCtx({ tokenMeter: meter, sessions: sessions.service })
  const result = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig({ wholeTurn: false }), { now: 1700000000000 })
  assert.equal(result.cuts, 3)
  const pruneEvents = appends.filter((a) => a.type === 'compaction/prune')
  const replacements = appends.filter((a) => a.type === 'tool/result')
  assert.equal(pruneEvents.length, 3)
  assert.equal(replacements.length, 3)
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(pruneEvents[i].data.shadowedSeqs, [rounds[i].resultSeq])
    assert.deepEqual(replacements[i].options.surfaceOp, { op: 'replace', startSeq: rounds[i].resultSeq, endSeq: rounds[i].resultSeq })
    assert.ok(session.surface.nodes.includes(rounds[i].assistantSeq), 'assistant message stays in per-result mode')
  }
})

test('runLocalCutMaintenance skips below the token threshold, error results and non-text results', async () => {
  // below threshold
  {
    const { session, appends } = makeSession(5)
    const meter = makeMeter(500)
    const sessions = recordingSessions()
    const { ctx } = makeCtx({ tokenMeter: meter, sessions: sessions.service })
    const result = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig({ minTokens: 20000 }))
    assert.equal(result.cuts, 0)
    assert.equal(result.reason, 'below-min-tokens')
    assert.equal(appends.length, 0)
  }
  // error and image content in old rounds are skipped; only the normal old round is cut
  {
    const { session, appends } = makeSession(5, {
      1: { isError: true },
      2: { content: [{ type: 'text', text: 'caption' }, { type: 'image', source: { kind: 'url', url: 'https://example.test/a.png' } }] },
    })
    const meter = makeMeter(50000)
    const sessions = recordingSessions()
    const { ctx } = makeCtx({ tokenMeter: meter, sessions: sessions.service })
    const result = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig())
    assert.equal(result.cuts, 1)
    assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 1)
  }
})

test('runLocalCutMaintenance caps cuts per run and stands down for live-compact', async () => {
  {
    const { session, appends } = makeSession(6)
    const meter = makeMeter(50000)
    const sessions = recordingSessions()
    const { ctx } = makeCtx({ tokenMeter: meter, sessions: sessions.service })
    const result = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig({ maxPerRun: 1 }))
    assert.equal(result.cuts, 1)
    assert.equal(appends.filter((a) => a.type === 'user/message' && a.options?.surfaceOp?.op === 'replace').length, 1)
  }
  {
    const { session, appends } = makeSession(5)
    const meter = makeMeter(50000)
    const sessions = recordingSessions()
    const { ctx } = makeCtx({ tokenMeter: meter, sessions: sessions.service, tools: { get: (name) => name === 'live_compact_context' ? { name } : undefined } })
    const result = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig())
    assert.equal(result.cuts, 0)
    assert.equal(result.reason, 'live-compact')
    assert.equal(appends.length, 0)
  }
  {
    const { session, appends } = makeSession(5)
    const meter = makeMeter(50000)
    const sessions = recordingSessions()
    class SpineCompactionEngine {}
    const { ctx } = makeCtx({ tokenMeter: meter, sessions: sessions.service, compaction: new SpineCompactionEngine() })
    const result = await runLocalCutMaintenance(ctx, makeAgent(session), cutConfig())
    assert.equal(result.cuts, 0)
    assert.equal(result.reason, 'live-compact')
    assert.equal(appends.length, 0)
  }
})

test('agent/status idle triggers local cut maintenance through apply', async () => {
  const { session, appends } = makeSession(5)
  const meter = makeMeter(50000)
  let flushedResolve
  const flushed = new Promise((resolve) => { flushedResolve = resolve })
  const sessions = {
    flush: async () => { flushedResolve(); return true },
  }
  const { ctx, listeners } = makeCtx({ tokenMeter: meter, sessions })
  apply(ctx, cutConfig())
  const agent = makeAgent(session)
  const onStatus = listeners.get('agent/status')
  assert.equal(typeof onStatus, 'function')
  onStatus({ agent, status: 'running' })
  assert.equal(appends.length, 0)
  onStatus({ agent, status: 'idle' })
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('local cut did not flush in time')), 5000)
    timer.unref?.()
  })
  try {
    await Promise.race([flushed, timeout])
  } finally {
    clearTimeout(timer)
  }
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 3)
})

test('API exposes and persists localCut settings', async () => {
  const { ctx, routes } = makeCtx({
    configEditor: { edit: async (_entry, change) => { ctx.__saved = change({}, {}) } },
  })
  apply(ctx, cutConfig())
  const req = new EventEmitter()
  req.method = 'GET'
  req.url = '/frugal/api'
  req.headers = { host: '127.0.0.1:1' }
  const res = { code: 0, body: '', writeHead(code) { this.code = code }, end(body) { this.body = body } }
  await routes.get('/frugal').handler(req, res)
  const got = JSON.parse(res.body)
  assert.equal(got.settings.localCut.keepRounds, 2)
  assert.equal(got.settings.localCut.enabled, true)

  const post = new EventEmitter()
  post.method = 'POST'
  post.url = '/frugal/api'
  post.headers = { host: '127.0.0.1:1' }
  post.destroy = () => {}
  const res2 = { code: 0, body: '', writeHead(code) { this.code = code }, end(body) { this.body = body } }
  const pending = routes.get('/frugal').handler(post, res2)
  post.emit('data', Buffer.from(JSON.stringify({ settings: { localCut: { keepRounds: 4, maxCardChars: 1200 } } })))
  post.emit('end')
  await pending
  assert.equal(res2.code, 200)
  assert.equal(ctx.__saved.localCut.keepRounds, 4)
  assert.equal(ctx.__saved.localCut.maxCardChars, 1200)
  assert.equal(ctx.__saved.localCut.enabled, true)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
