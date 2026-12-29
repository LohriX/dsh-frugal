import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-extras-'))
process.env.DSH_HOME = home

const { acquireLock, locksDir } = await import('../lib/lock.js')
const { archiveShadowAsync, shutdownWorker } = await import('../lib/worker.js')
const { parseShellReadTargets, classifyReadTarget, normalizeReadPath } = await import('../lib/read-targets.js')
const { inheritedInfo, findInheritedBackup, inheritedNote } = await import('../lib/inheritance.js')
const { repairEvents, repairSessionFile, parseSessionLog } = await import('../lib/repair-v4.js')
const { tableDelta, revisionPreview } = await import('../lib/tables.js')
const { buildIngressPreview, resolveIngressConfig, ingressDecision } = await import('../lib/ingress.js')
const { ActiveWorkTracker, resolvePolicyConfig, POLICY_PRIORS } = await import('../lib/economics.js')
const { buildDeterministicCompactionSummary } = await import('../lib/compaction/summary.js')
const { planLocalCutActions, resolveLocalCutConfig, cutsDir } = await import('../lib/local-cut.js')

test('多进程锁：独占获取、超时返回 null、释放后可重入、陈旧锁自动清理', async () => {
  const first = await acquireLock('session-lock-test', { timeoutMs: 0 })
  assert.ok(first)
  const second = await acquireLock('session-lock-test', { timeoutMs: 0 })
  assert.equal(second, null)
  await first.release()
  const third = await acquireLock('session-lock-test', { timeoutMs: 0 })
  assert.ok(third)
  await third.release()

  // 陈旧锁：死 pid + 旧 mtime
  await mkdir(locksDir(), { recursive: true })
  const stalePath = join(locksDir(), 'stale-test.lock')
  await writeFile(stalePath, JSON.stringify({ pid: 999999, token: 'old', at: 0 }), 'utf8')
  const old = new Date(Date.now() - 120000)
  await utimes(stalePath, old, old)
  const recovered = await acquireLock('stale-test', { timeoutMs: 0, staleMs: 1000 })
  assert.ok(recovered)
  await recovered.release()
})

test('后台 worker：异步归档 Shadow 并校验内容', async () => {
  const result = await archiveShadowAsync('worker-shadow-content', { kind: 'test' })
  assert.ok(result.id)
  assert.ok(result.path)
  const text = await readFile(result.path, 'utf8')
  assert.equal(text, 'worker-shadow-content')
  shutdownWorker()
})

test('读取目标路径识别：只读命令走 read 阈值，写入/搜索表达式不算', () => {
  assert.equal(parseShellReadTargets('cat src/app.js').isRead, true)
  assert.deepEqual(parseShellReadTargets('cat src/app.js').paths, ['src/app.js'])
  assert.equal(parseShellReadTargets('grep -n "foo" src/app.js').isRead, true)
  assert.equal(parseShellReadTargets('sed -n 1,20p src/app.js').isRead, true)
  assert.equal(parseShellReadTargets('Get-Content C:\\tmp\\a.txt').isRead, true)
  assert.equal(parseShellReadTargets('sed -i s/a/b/ src/app.js'), null)
  assert.equal(parseShellReadTargets('echo hi > out.txt'), null)
  assert.equal(parseShellReadTargets('ls -la'), null)
  assert.equal(parseShellReadTargets('cat src/app.js | grep foo'), null)
  assert.equal(classifyReadTarget('read', { path: 'src/app.js' }).isRead, true)
  assert.equal(normalizeReadPath('https://example.com/a'), null)
  assert.equal(normalizeReadPath('C:\\tmp\\a.txt'), 'C:\\tmp\\a.txt')
})

test('分叉继承：识别继承前缀并解析父会话备份', async () => {
  const session = {
    id: 'child-1',
    header: { origin: 'user', parentSession: 'parent-1', isSeeded: true },
    inheritedEventCount: 10,
  }
  assert.equal(inheritedInfo(session, 3).inherited, true)
  assert.equal(inheritedInfo(session, 12).inherited, false)
  assert.match(inheritedNote(session, 3), /inherited/)
  await mkdir(cutsDir(), { recursive: true })
  const backup = join(cutsDir(), '123-parent-1-round-2-4-0.txt')
  await writeFile(backup, 'parent backup content', 'utf8')
  const found = await findInheritedBackup(session, 3)
  assert.equal(found, backup)
  assert.equal(await findInheritedBackup(session, 12), null)
})

test('repair-v4：删除孤立 prune、过滤失效引用并保留备份', async () => {
  const events = [
    { seq: 1, type: 'user/message', data: {} },
    { seq: 2, type: 'compaction/prune', data: { shadowedSeqs: [1] } },
    { seq: 3, type: 'compaction/prune', data: { shadowedSeqs: [1] } },
    { seq: 4, type: 'user/message', data: {}, sourceEventSeqs: [3, 99] },
  ]
  const result = repairEvents(events)
  assert.equal(result.removedPrunes, 1)
  assert.equal(result.fixedRefs, 1)
  assert.equal(result.events.length, 3)
  assert.deepEqual(result.events.find((event) => event.seq === 4).sourceEventSeqs, [3])

  const file = join(home, 'session.jsonl')
  await writeFile(file, events.map((event) => JSON.stringify(event)).join('\n') + '\n', 'utf8')
  const dry = await repairSessionFile(file, { dryRun: true })
  assert.equal(dry.changed, true)
  assert.equal(dry.removedPrunes, 1)
  const applied = await repairSessionFile(file, { dryRun: false })
  assert.equal(applied.changed, true)
  const backup = await readFile(`${file}.bak`, 'utf8')
  assert.equal(parseSessionLog(backup).events.length, 4)
  const repaired = parseSessionLog(await readFile(file, 'utf8'))
  assert.equal(repaired.events.length, 3)
})

test('数值表修订差量：只输出变化的行/单元格', () => {
  const before = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ id: i + 1, score: i * 10 })))
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: i + 1, score: i * 10 }))
  rows[9].score = 999
  rows.push({ id: 31, score: 310 })
  const after = JSON.stringify(rows)
  const delta = tableDelta(before, after, { maxChars: 1200 })
  assert.ok(delta)
  assert.equal(delta.changed, 1)
  assert.equal(delta.added, 1)
  assert.match(delta.text, /~ \[10\] 10: score: 90 → 999/)
  assert.match(delta.text, /\+ \[31\] 31 \| 310/)
  const revision = revisionPreview(before, after, { maxChars: 1200 })
  assert.ok(revision)
  assert.equal(revision.strategy, 'numeric-table-delta')
  assert.ok(revision.text.length < after.length)
  const preview = buildIngressPreview(after, { previewChars: 1200, spillPath: 'C:/tmp/spill.txt', previousText: before })
  assert.equal(preview.strategy, 'numeric-table-delta')
})

test('Penro 预设矩阵与活跃工作滞回状态机', () => {
  assert.equal(resolvePolicyConfig({ preset: 'latest' }).activeWorkHysteresis, 2)
  assert.equal(resolvePolicyConfig({ preset: 'vnext' }).lambda, 1.1)
  assert.equal(resolvePolicyConfig({ preset: 'experimental' }).lambda, 1.2)
  assert.equal(resolvePolicyConfig({ preset: 'unknown' }).preset, 'paper-v1')
  assert.equal(resolvePolicyConfig({ firstStepPrefix: true }).firstStepPrefix, true)
  assert.equal(POLICY_PRIORS.DEFAULT_ACTIVE_WORK_HYSTERESIS, 2)

  const tracker = new ActiveWorkTracker({ hysteresisSteps: 2, idleSteps: 2 })
  assert.equal(tracker.observeStep({ userTurn: true }), true)
  assert.equal(tracker.observeStep({ toolCall: true }), true)
  assert.equal(tracker.observeStep({ finalAnswer: true }), true)
  assert.equal(tracker.observeStep({ finalAnswer: true }), false)
  assert.equal(tracker.isActive(), false)
  assert.equal(tracker.observeStep({ toolCall: true }), true)
  assert.equal(tracker.observeStep({}), true)
  assert.equal(tracker.observeStep({}), true)
  assert.equal(tracker.observeStep({}), false)
})

test('engineMode=local 时纯对话也强制确定性摘要', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '帮我总结一下方案' }] },
    { role: 'assistant', content: [{ type: 'text', text: '方案分为三步。' }] },
  ]
  assert.equal(buildDeterministicCompactionSummary({ messages }, { maxChars: 4000 }), null)
  const forced = buildDeterministicCompactionSummary({ messages }, { maxChars: 4000, force: true })
  assert.ok(forced)
  assert.match(forced.summary[0].text, /用户请求/)
  assert.match(forced.summary[0].text, /助手结论/)
})

test('最近数值工具组保护：含数值表的旧轮不被小切', () => {
  const numeric = JSON.stringify(Array.from({ length: 400 }, (_, i) => ({ id: i + 1, value: i * 2 })))
  const texts = [numeric, 'x'.repeat(3000), 'y'.repeat(3000), 'z'.repeat(3000), 'w'.repeat(3000)]
  let seq = 0
  const events = new Map()
  const nodes = []
  const seed = (type, data) => {
    seq += 1
    const event = { seq, type, data }
    events.set(seq, event)
    nodes.push(seq)
    return event
  }
  seed('user/message', { role: 'user', content: [{ type: 'text', text: '开始' }] })
  texts.forEach((text, index) => {
    const callId = `call-${index}`
    seed('assistant/message', { turn: index + 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '读取数据' }, { type: 'tool-call', id: callId, name: 'read', arguments: '{}' }] } })
    seed('tool/result', { turn: index + 1, step: 1, message: { role: 'tool', toolCallId: callId, source: { callId }, content: [{ type: 'text', text }] } })
  })
  const session = {
    id: 'numeric-session',
    header: { origin: 'user' },
    surface: { nodes },
    eventAt: (s) => events.get(s),
    deriveEventMessage: (event) => (event.type === 'user/message' ? event.data : event.data?.message),
    snapshotEvents: () => [...events.values()],
  }
  const meter = {
    measure: () => ({ totalTokens: 100000 }),
    estimateMessage: (message) => Math.ceil(JSON.stringify(message).length / 3),
  }
  const base = { keepRounds: 2, keepRoundTokens: 0, minTokens: 0, chunkMin: 0, maxCardChars: 900, minSavedChars: 800 }
  const protectedActions = planLocalCutActions(session, resolveLocalCutConfig({ ...base, protectNumericGroups: true }), meter)
  assert.equal(protectedActions.some((action) => action.startSeq === 2), false)
  const unprotectedActions = planLocalCutActions(session, resolveLocalCutConfig({ ...base, protectNumericGroups: false }), meter)
  assert.equal(unprotectedActions.some((action) => action.startSeq === 2), true)
})

test('L1 读取类 shell 命令使用 read 阈值', () => {
  const ingress = resolveIngressConfig({})
  // 20000 字符：普通工具会归档，read 类不归档（readMaxChars 36000）。
  assert.equal(ingressDecision(ingress, 'pwsh', 20000, { isRead: false }).reason, 'size')
  assert.equal(ingressDecision(ingress, 'pwsh', 20000, { isRead: true }), null)
})

test('共享工具 util.js：clampInt/sanitizeTag/parseJsonArgs/toList', async () => {
  const { clampInt, clampNumber, sanitizeTag, parseJsonArgs, toList, sliceStart, sliceEnd } = await import('../lib/util.js')
  assert.equal(clampInt('12.9', 0, 10, 5), 10)
  assert.equal(clampInt('bad', 0, 10, 5), 5)
  assert.equal(clampNumber('0.5', 0, 1, 0.1), 0.5)
  assert.equal(sanitizeTag('a/b:c', 'x'), 'a_b_c')
  assert.deepEqual(parseJsonArgs('{"a":1}'), { a: 1 })
  assert.equal(parseJsonArgs('not json'), undefined)
  assert.deepEqual(toList('a, b', []), ['a', 'b'])
  assert.equal(sliceStart('abcdef', 3), 'abc')
  assert.equal(sliceEnd('abcdef', 3), 'def')
})

test('penro.js 已合并进 economics.js，策略与估计器统一从 economics 导出', async () => {
  const economics = await import('../lib/economics.js')
  assert.equal(typeof economics.SessionEstimators, 'function')
  assert.equal(typeof economics.evaluateCompressionValue, 'function')
  assert.equal(typeof economics.resolvePolicyConfig, 'function')
  assert.equal(typeof economics.ActiveWorkTracker, 'function')
})

test('设置页按分组标签组织，并暴露高级策略项', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.ok(source.includes("data-fg-tabs"))
  assert.ok(source.includes("tab === 'basic'"))
  assert.ok(source.includes("tab === 'compress'"))
  assert.ok(source.includes("tab === 'protect'"))
  assert.ok(source.includes("tab === 'advanced'"))
  assert.ok(source.includes('高级策略（Penro 经济学 / 路由 / 保护）'))
  assert.ok(source.includes('firstStepPrefix'))
  assert.ok(source.includes('engineMode'))
  assert.ok(source.includes('reasoningGuard'))
})

test.after(async () => {
  shutdownWorker()
  await rm(home, { recursive: true, force: true })
})
