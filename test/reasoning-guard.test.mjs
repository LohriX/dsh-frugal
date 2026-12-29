import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-reasoning-'))
process.env.DSH_HOME = home

const { apply, resolveConfig } = await import('../index.js')
const { runLocalCutMaintenance } = await import('../lib/local-cut.js')
const { collectFoldableRanges } = await import('../lib/stage-fold.js')
const { messageHasProtectedReasoning, messageHasProtectedReplay } = await import('../lib/reasoning-guard.js')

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
    id: 'session-reasoning-test',
    header: { origin: 'user' },
    surface,
    append,
    eventAt: (s) => events.get(s),
    snapshotEvents: () => [...events.values()],
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
    get seq() { return seq + 1 },
  }
  append('user/message', { role: 'user', content: [{ type: 'text', text: '开始' }] })
  for (let r = 1; r <= roundCount; r += 1) {
    const custom = overrides[r] || {}
    const callId = `call-${r}`
    const content = [{ type: 'tool-call', id: callId, name: 'pwsh', arguments: JSON.stringify({ command: 'npm test' }) }]
    if (custom.reasoning) {
      content.unshift({
        type: 'reasoning',
        text: '内部推理',
        ...(custom.signed ? { signature: 'sig' } : {}),
        ...(custom.encrypted ? { encrypted: true } : {}),
      })
    }
    if (custom.redactedThinking) content.unshift({ type: 'redacted_thinking' })
    let source
    if (custom.protectedReplay) {
      source = {
        kind: 'model',
        provider: 'p',
        model: 'm',
        replayState: {
          response: { kind: 'pi-ai', version: 2, api: 'openai-responses', provider: 'p', model: 'm' },
          blocks: content.map((block) => block.type === 'reasoning'
            ? { type: 'reasoning', thinkingSignature: 'sig' }
            : { type: block.type }),
        },
      }
    } else if (custom.replayState) {
      source = { kind: 'model', provider: 'p', model: 'm', replayState: { token: 'x' } }
    }
    const assistant = append('assistant/message', {
      turn: 1,
      step: r,
      message: {
        role: 'assistant',
        content,
        ...(source ? { source } : {}),
      },
    })
    const result = append('tool/result', {
      turn: 1,
      step: r,
      message: { role: 'tool', toolCallId: callId, source: { callId }, isError: false, content: [{ type: 'text', text: execLines(90, 70) }] },
    })
    rounds.push({ round: r, assistantSeq: assistant.seq, resultSeq: result.seq })
  }
  appends.length = 0
  return { session, appends, rounds }
}

function makeCtx() {
  const tools = new Map()
  const meter = {
    measure: () => ({ totalTokens: 60000 }),
    estimateMessage: (message) => Math.max(1, Math.ceil(JSON.stringify(message?.content ?? '').length / 4)),
  }
  const sessions = { flush: async () => true }
  const ctx = {
    fiber: { entry: { id: 'frugal' } },
    effect(factory) { return factory() },
    on() { return () => {} },
    get(name) {
      if (name === 'tools') return { get: (n) => tools.get(n), getAll: () => [...tools.values()], register: (def) => { tools.set(def.name, def); return () => {} } }
      if (name === 'tokenMeter') return meter
      if (name === 'sessions') return sessions
      if (name === 'compaction') return {}
      return undefined
    },
    systemPrompt: { section() { return () => {} } },
    commands: { register() { return () => {} } },
    webServer: { register() { return () => {} } },
    tools: { register(def) { tools.set(def.name, def); return () => {} }, get: (n) => tools.get(n), getAll: () => [...tools.values()] },
  }
  return { ctx, tools }
}

const cutConfig = (guard = true, localCutPatch = {}) => resolveConfig({
  localCut: { enabled: true, keepRounds: 2, minTokens: 1000, minResultChars: 2000, maxCardChars: 900, minSavedChars: 800, maxPerRun: 10, chunkMin: 0, chunkMax: 1, keepRoundTokens: 0, bigGate: 10000000, midTurn: { enabled: false }, ...localCutPatch },
  stageFold: { enabled: true, keepRounds: 2, maxRoundsPerFold: 2, minSavedTokens: 50, maxSummaryChars: 4000 },
  reasoningGuard: { enabled: guard },
})

test('messageHasProtectedReasoning only protects encrypted/signed/redacted reasoning, not plain reasoning or replayState', () => {
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool-call', id: 'c', name: 'pwsh', arguments: '{}' }] }), false)
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'reasoning', text: 'think' }] }), false)
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'thinking', text: 'think' }] }), false)
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'reasoning', text: 'think', signature: 'sig' }] }), true)
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'reasoning', text: 'think', encrypted: true }] }), true)
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'redacted_thinking' }] }), true)
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'text', text: 'x', signature: 'sig' }] }), true)
  assert.equal(messageHasProtectedReasoning({ role: 'assistant', content: [{ type: 'text', text: 'x' }], source: { kind: 'model', replayState: { a: 1 } } }), false)
})

test('messageHasProtectedReplay follows live-compact: bound APIs with signed/redacted reasoning only', () => {
  const base = { role: 'assistant', content: [{ type: 'reasoning', text: 'think' }, { type: 'tool-call', id: 'c', name: 'pwsh', arguments: '{}' }] }
  const replay = (api, block) => ({
    ...base,
    source: {
      kind: 'model', provider: 'p', model: 'm',
      replayState: {
        response: { kind: 'pi-ai', version: 2, api, provider: 'p', model: 'm' },
        blocks: [block, { type: 'tool-call' }],
      },
    },
  })
  assert.equal(messageHasProtectedReplay(replay('openai-responses', { type: 'reasoning', thinkingSignature: 'sig' })), true)
  assert.equal(messageHasProtectedReplay(replay('anthropic-messages', { type: 'reasoning', redacted: true })), true)
  assert.equal(messageHasProtectedReplay(replay('openai-completions', { type: 'reasoning', thinkingSignature: 'reasoning_content' })), false)
  assert.equal(messageHasProtectedReplay(replay('openai-responses', { type: 'reasoning' })), false)
  assert.equal(messageHasProtectedReasoning(replay('openai-responses', { type: 'reasoning', thinkingSignature: 'sig' })), true)
  assert.equal(messageHasProtectedReasoning(replay('openai-completions', { type: 'reasoning', thinkingSignature: 'reasoning_content' })), false)
})

test('L2 whole-turn cut removes plain reasoning assistant messages together with their results', async () => {
  const { session, appends, rounds } = makeSession(5, { 1: { reasoning: true } })
  const { ctx } = makeCtx()
  const result = await runLocalCutMaintenance(ctx, { id: 'agent-r', status: 'idle', session }, cutConfig(true))
  assert.equal(result.cuts, 3)
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 3)
  assert.ok(!session.surface.nodes.includes(rounds[0].resultSeq))
  assert.ok(!session.surface.nodes.includes(rounds[0].assistantSeq), 'whole-turn card replaces the assistant message too')
  assert.ok(!session.surface.nodes.includes(rounds[1].resultSeq))
  assert.ok(!session.surface.nodes.includes(rounds[2].resultSeq))
  assert.equal((await readdir(join(home, 'frugal-cuts'))).length, 3)
})

test('L2 per-result mode keeps assistant reasoning messages when wholeTurn is disabled', async () => {
  const { session, appends, rounds } = makeSession(5, { 1: { reasoning: true } })
  const { ctx } = makeCtx()
  const result = await runLocalCutMaintenance(ctx, { id: 'agent-r', status: 'idle', session }, cutConfig(true, { wholeTurn: false }))
  assert.equal(result.cuts, 3)
  assert.equal(appends.filter((a) => a.type === 'tool/result').length, 3)
  assert.ok(session.surface.nodes.includes(rounds[0].assistantSeq), 'assistant reasoning message stays in per-result mode')
  assert.ok(!session.surface.nodes.includes(rounds[0].resultSeq))
})

test('L2 local cut still runs when assistant messages carry plain replayState', async () => {
  const { session, appends } = makeSession(5, { 1: { replayState: true } })
  const { ctx } = makeCtx()
  const result = await runLocalCutMaintenance(ctx, { id: 'agent-r', status: 'idle', session }, cutConfig(true))
  assert.equal(result.cuts, 3)
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 3)
})

test('L2 local cut skips only rounds with signed/encrypted reasoning', async () => {
  const { session, appends } = makeSession(5, { 1: { reasoning: true, signed: true } })
  const { ctx } = makeCtx()
  const result = await runLocalCutMaintenance(ctx, { id: 'agent-r', status: 'idle', session }, cutConfig(true))
  assert.equal(result.cuts, 2)
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 2)
})

test('L3 foldable ranges exclude signed reasoning rounds and the tool rejects protected ranges', async () => {
  const { session } = makeSession(5, { 1: { reasoning: true, signed: true } })
  const ranges = collectFoldableRanges(session, { keepRounds: 2, maxRoundsPerFold: 2 }, { estimateMessage: () => 10 })
  assert.equal(ranges.length, 1)
  assert.equal(ranges[0].startSeq, 6)
  assert.equal(ranges[0].endSeq, 7)

  const { ctx, tools } = makeCtx()
  apply(ctx, cutConfig(true))
  const foldTool = tools.get('frugal_fold')
  const list = await foldTool.execute({ action: 'list' }, { agent: { session } })
  assert.match(list.message, /startSeq=6 endSeq=7/)
  assert.doesNotMatch(list.message, /startSeq=2 endSeq=5/)
  const rejected = await foldTool.execute({ action: 'fold', startSeq: 2, endSeq: 5, summary: '摘要' }, { agent: { session } })
  assert.match(rejected.message, /不可折叠/)
})

test('L3 stage fold is not paused by plain replayState, but excludes protected replay ranges', async () => {
  {
    const { session } = makeSession(5, { 1: { replayState: true } })
    const { ctx, tools } = makeCtx()
    apply(ctx, cutConfig(true))
    const foldTool = tools.get('frugal_fold')
    const list = await foldTool.execute({ action: 'list' }, { agent: { session } })
    assert.match(list.message, /startSeq=2 endSeq=5/)
    assert.doesNotMatch(list.message, /已暂停阶段折叠/)
  }
  {
    const { session } = makeSession(5, { 1: { reasoning: true, protectedReplay: true } })
    const { ctx, tools } = makeCtx()
    apply(ctx, cutConfig(true))
    const foldTool = tools.get('frugal_fold')
    const list = await foldTool.execute({ action: 'list' }, { agent: { session } })
    assert.match(list.message, /startSeq=6 endSeq=7/)
    assert.doesNotMatch(list.message, /startSeq=2 endSeq=5/)
  }
})

test('disabling reasoningGuard allows cutting a session with signed reasoning', async () => {
  const { session, appends } = makeSession(5, { 1: { reasoning: true, signed: true } })
  const { ctx } = makeCtx()
  const result = await runLocalCutMaintenance(ctx, { id: 'agent-r', status: 'idle', session }, cutConfig(false))
  assert.equal(result.cuts, 3)
  assert.equal(appends.filter((a) => a.type === 'compaction/prune').length, 3)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
