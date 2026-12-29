import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-midturn-'))
process.env.DSH_HOME = home

const { apply, resolveConfig } = await import('../index.js')
const { LOCAL_CUT_MARKER } = await import('../lib/local-cut.js')

const execLines = (count, width) =>
  Array.from({ length: count }, (_, index) => `output ${index} ` + 'x'.repeat(width)).join('\n')

function makeSession(roundCount = 5) {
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
    if (type === 'compaction/prune' || type === 'step/end' || type === 'step/start' || type === 'turn/end') return event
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
    id: 'session-mid-test',
    header: { origin: 'user' },
    surface,
    append,
    eventAt: (s) => events.get(s),
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
    // DSH Session.seq is the next seq to be assigned; the last event is seq - 1.
    get seq() { return seq + 1 },
  }

  const addRound = (round, step) => {
    const callId = `call-${round}`
    const assistant = append('assistant/message', {
      turn: 1,
      step,
      message: {
        role: 'assistant',
        content: [{ type: 'tool-call', id: callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) }],
      },
    })
    const result = append('tool/result', {
      turn: 1,
      step,
      message: {
        role: 'tool',
        toolCallId: callId,
        source: { callId },
        isError: false,
        content: [{ type: 'text', text: execLines(90, 70) }],
      },
    })
    const end = append('step/end', { turn: 1, step })
    rounds.push({ round, callId, assistantSeq: assistant.seq, resultSeq: result.seq, stepEndSeq: end.seq })
  }

  append('user/message', { role: 'user', content: [{ type: 'text', text: '开始排查问题' }] })
  for (let r = 1; r <= roundCount; r += 1) addRound(r, r)
  appends.length = 0
  return { session, appends, rounds, addRound }
}

function makeCtx({ meter, sessions } = {}) {
  const listeners = new Map()
  const routes = new Map()
  const registeredTools = new Map()
  const tools = {
    get: (name) => registeredTools.get(name),
    getAll: () => [...registeredTools.values()],
    register: (definition) => { registeredTools.set(definition.name, definition); return () => {} },
  }
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on(name, fn) {
      const list = listeners.get(name) || []
      list.push(fn)
      listeners.set(name, list)
      return () => {}
    },
    get(name) {
      if (name === 'tokenMeter') return meter
      if (name === 'sessions') return sessions
      if (name === 'compaction') return {}
      if (name === 'tools') return tools
      return undefined
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
    webServer: { register(route) { routes.set(route.path, route); return () => {} } },
    tools,
  }
  return { ctx, listeners, routes }
}

function makeMeter(totalTokens = 60000) {
  return {
    measure: () => ({ totalTokens }),
    estimateMessage: (message) => Math.max(1, Math.ceil(JSON.stringify(message?.content ?? '').length / 4)),
  }
}

function makeRunner(listeners) {
  return async (payload, core = async () => ({ kind: 'enter' })) => {
    const fns = listeners.get('agent/pre-step') || []
    let index = 0
    const next = async () => {
      if (index < fns.length) return fns[index++](payload, next)
      return core()
    }
    return next()
  }
}

function makeConfig(midTurn = {}) {
  return resolveConfig({
    ingress: { enabled: false },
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
      midTurn: {
        enabled: true,
        minTokens: 48000,
        maxPerTurn: 4,
        stepGap: 2,
        maxPerRun: 2,
        ...midTurn,
      },
    },
  })
}

function makeAgent(session, status = 'running') {
  return { id: 'agent-mid', status, session, inbox: { nextStep: [], nextTurn: [] } }
}

function makePayload(agent, step = 6) {
  return { agent, signal: new AbortController().signal, turn: 1, step, messages: [] }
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

test('mid-turn cut runs after a completed tool step, respects maxPerRun, stepGap and maxPerTurn', async () => {
  const { session, appends, rounds, addRound } = makeSession(5)
  const meter = makeMeter(60000)
  let flushes = 0
  const sessions = { flush: async () => { flushes += 1; return true } }
  const { ctx, listeners, routes } = makeCtx({ meter, sessions })
  apply(ctx, makeConfig())
  const runPreStep = makeRunner(listeners)
  const agent = makeAgent(session)

  const decision = await runPreStep(makePayload(agent, 6))
  assert.deepEqual(decision, { kind: 'enter' })
  const prunes = appends.filter((a) => a.type === 'compaction/prune')
  const replacements = appends.filter((a) => a.type === 'user/message' && a.options?.surfaceOp?.op === 'replace')
  assert.equal(prunes.length, 2)
  assert.equal(replacements.length, 2)
  assert.equal(flushes, 1)
  for (const replace of replacements) {
    assert.equal(replace.options.surfaceOp.op, 'replace')
    assert.equal(replace.options.sourceEventSeqs.length, 3)
    assert.ok(replace.data.content[0].text.includes(LOCAL_CUT_MARKER))
    assert.equal(replace.data.source.kind, 'frugal-cut')
  }
  assert.ok(!session.surface.nodes.includes(rounds[0].resultSeq))
  assert.ok(!session.surface.nodes.includes(rounds[0].assistantSeq))
  assert.ok(!session.surface.nodes.includes(rounds[1].resultSeq))
  assert.ok(!session.surface.nodes.includes(rounds[1].assistantSeq))
  assert.ok(session.surface.nodes.includes(rounds[2].resultSeq))
  assert.ok(session.surface.nodes.includes(rounds[4].resultSeq))
  const api = await getApi(routes)
  assert.ok(api.stats.midCuts >= 2)
  assert.ok(api.stats.cuts >= 2)
  assert.equal((await readdir(join(home, 'frugal-cuts'))).length, 2)

  // Next tool step: gap is only 1 step, so no cut.
  addRound(6, 6)
  const beforeGap = appends.length
  await runPreStep(makePayload(agent, 7))
  assert.equal(appends.length, beforeGap, 'gap step must not append cut events')
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 2)

  // Two steps after the last cut: allowed again, cuts the next two old results.
  addRound(7, 7)
  const beforeSecond = appends.length
  await runPreStep(makePayload(agent, 8))
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 4)
  assert.equal(appends.filter((a) => a.type === 'user/message' && a.options?.surfaceOp?.op === 'replace').length, 4)
  assert.equal(appends.length, beforeSecond + 4)
  assert.equal(flushes, 2)

  // maxPerTurn is now reached (4 cuts); even after the gap, no more mid-turn cuts this turn.
  addRound(8, 8)
  addRound(9, 9)
  const beforeMax = appends.length
  await runPreStep(makePayload(agent, 10))
  assert.equal(appends.length, beforeMax, 'maxPerTurn must stop further mid-turn cuts')
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 4)
})

test('mid-turn cut skips when not running, when messages are queued, when step is 1, or when core rejects', async () => {
  const cases = [
    { name: 'idle agent', setup: (agent) => { agent.status = 'idle' } },
    { name: 'queued messages', setup: (_agent, payload) => { payload.messages = [{ role: 'user', content: [{ type: 'text', text: '新消息' }] }] } },
    { name: 'step 1', setup: (_agent, payload) => { payload.step = 1 } },
    { name: 'inbox pending', setup: (agent) => { agent.inbox.nextStep = ['pending'] } },
    { name: 'core rejects', core: async () => ({ kind: 'reject' }) },
    { name: 'core appends during next', core: async (session) => { session.append('step/end', { turn: 1, step: 1 }); return { kind: 'enter' } } },
  ]
  for (const item of cases) {
    const { session, appends } = makeSession(5)
    const meter = makeMeter(60000)
    const sessions = { flush: async () => true }
    const { ctx, listeners } = makeCtx({ meter, sessions })
    apply(ctx, makeConfig())
    const runPreStep = makeRunner(listeners)
    const agent = makeAgent(session)
    const payload = makePayload(agent, 6)
    if (item.setup) item.setup(agent, payload)
    const core = item.core ? () => item.core(session) : undefined
    await runPreStep(payload, core)
    assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 0, item.name)
  }
})

test('mid-turn cut can be disabled and respects the mid-turn token threshold', async () => {
  {
    const { session, appends } = makeSession(5)
    const { ctx, listeners } = makeCtx({ meter: makeMeter(60000), sessions: { flush: async () => true } })
    apply(ctx, makeConfig({ enabled: false }))
    const runPreStep = makeRunner(listeners)
    await runPreStep(makePayload(makeAgent(session), 6))
    assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 0)
  }
  {
    const { session, appends } = makeSession(5)
    const { ctx, listeners } = makeCtx({ meter: makeMeter(30000), sessions: { flush: async () => true } })
    apply(ctx, makeConfig({ minTokens: 48000 }))
    const runPreStep = makeRunner(listeners)
    await runPreStep(makePayload(makeAgent(session), 6))
    assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 0)
  }
})

test('resolveConfig normalizes midTurn defaults and bounds', () => {
  const defaults = resolveConfig({}).localCut.midTurn
  assert.deepEqual(defaults, { enabled: true, minTokens: 48000, maxPerTurn: 200, stepGap: 1, maxPerRun: 50 })
  const clamped = resolveConfig({ localCut: { midTurn: { minTokens: 1, maxPerTurn: 99, stepGap: 0, maxPerRun: 0 } } }).localCut.midTurn
  assert.equal(clamped.minTokens, 1000)
  assert.equal(clamped.maxPerTurn, 99)
  assert.equal(clamped.stepGap, 1)
  assert.equal(clamped.maxPerRun, 1)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
