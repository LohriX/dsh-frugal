import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'frugal-penro-'))
process.env.DSH_HOME = home

const {
  DEFAULT_ECONOMICS,
  computeIngressThreshold,
  shouldOffloadMeasuredIngress,
  createEconomicsState,
  resolveEconomicsConfig,
} = await import('../lib/economics.js')
const { resolveIngressConfig, ingressDecision, buildIngressPreview } = await import('../lib/ingress.js')
const { tablePreview, extractNumericTable } = await import('../lib/tables.js')
const {
  SessionEstimators,
  evaluateCompressionValue,
  computeBrakingMargin,
  resolveOutputReserve,
  evaluateBraking,
  resolvePolicyConfig,
  POLICY_PRIORS,
} = await import('../lib/economics.js')
const { paginateText, formatDirectory } = await import('../lib/context-read.js')

test('L1 默认参数与 live-compact 对齐：preview 650、q0=0.10、roundtrip 400/350', () => {
  assert.equal(DEFAULT_ECONOMICS.previewTokens, 650)
  assert.equal(DEFAULT_ECONOMICS.qOffload, 0.1)
  assert.equal(DEFAULT_ECONOMICS.maxQ, 0.85)
  assert.equal(DEFAULT_ECONOMICS.errorMinTokens, 8000)
  const state = createEconomicsState({})
  assert.equal(state.qOffload, 0.1)
  assert.equal(state.carrySteps, 0)
})

test('L1 动态阈值在 100K 上下文约 1.7K token，不再叠加 4K token 下限', () => {
  const tokens = computeIngressThreshold({ latestTokens: 100000, qOffload: 0.1, carrySteps: 2 })
  assert.ok(tokens >= 1650 && tokens <= 1800, `expected ~1713, got ${tokens}`)
  const ingress = resolveIngressConfig({})
  // 10000 字符约 3.3K token：旧实现因 4K 下限不归档，新实现应归档。
  assert.equal(ingressDecision(ingress, 'pwsh', 10000).reason, 'size')
  assert.equal(ingressDecision(ingress, 'pwsh', 1000), null)
  // 错误结果走独立的 8K token 下限。
  assert.equal(ingressDecision(ingress, 'pwsh', 10000, { isError: true }), null)
  assert.equal(ingressDecision(ingress, 'pwsh', 30000, { isError: true }).reason, 'error')
})

test('L1 实测收益判断：大输出归档划算，小输出不划算', () => {
  const big = shouldOffloadMeasuredIngress({
    latestTokens: 100000,
    carrySteps: 2,
    totalTokens: 20000,
    previewTokens: 650,
    qOffload: 0.1,
  })
  assert.equal(big, true)
  const small = shouldOffloadMeasuredIngress({
    latestTokens: 100000,
    carrySteps: 2,
    totalTokens: 1400,
    previewTokens: 650,
    qOffload: 0.1,
  })
  assert.equal(small, false)
})

test('数值表预览：JSON 数组与 CSV 保留行号与数值列', () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({ id: i + 1, name: `item-${i + 1}`, latency_ms: 100 + i, errors: i % 3 }))
  const json = JSON.stringify(rows)
  const table = tablePreview(json, { maxChars: 1200 })
  assert.ok(table)
  assert.equal(table.strategy, 'numeric-table')
  assert.match(table.text, /# 数值表（共 80 行/)
  assert.match(table.text, /\[1\] 1 \| 100 \| 0/)
  assert.ok(table.text.length < json.length)

  const csv = ['id,name,latency_ms,errors', ...rows.map((row) => `${row.id},${row.name},${row.latency_ms},${row.errors}`)].join('\n')
  const csvTable = extractNumericTable(csv)
  assert.ok(csvTable)
  assert.deepEqual(csvTable.columns, ['id', 'latency_ms', 'errors'])
  assert.equal(csvTable.totalRows, 80)

  assert.equal(tablePreview('just some prose without numbers', { maxChars: 500 }), null)
})

test('入站预览优先使用数值表', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, score: i * 1.5, ok: i % 2 === 0 }))
  const full = JSON.stringify(rows)
  const preview = buildIngressPreview(full, { previewChars: 1200, spillPath: 'C:/tmp/spill.txt' })
  assert.ok(preview)
  assert.equal(preview.strategy, 'numeric-table')
  assert.match(preview.text, /# 数值表/)
  assert.match(preview.text, /thrift-spill|spill\.txt/)
})

test('SessionEstimators：在线更新 τ、q、步长分位与保留比例', () => {
  const est = new SessionEstimators()
  assert.equal(est.qOffload, 0.1)
  est.observeStep(10000)
  est.observeStep(12000)
  assert.equal(est.lastStepTokens, 2000)
  assert.ok(est.stepQuantile(0.9) >= 2000)
  est.observeArchive()
  const qAfterArchive = est.qOffload
  est.observeReadback()
  assert.ok(est.qOffload > qAfterArchive)
  assert.ok(est.tau > POLICY_PRIORS.INIT_REUSE_TAU)
  est.observeCompaction(2000, 20000)
  assert.ok(est.ewmaSummaryRatio > POLICY_PRIORS.INIT_SUMMARY_RATIO)
  est.observeFold(1200, 2000)
  assert.ok(est.ewmaFoldRatio > POLICY_PRIORS.INIT_FOLD_RATIO)
  const snap = est.snapshot()
  assert.equal(snap.readbacks, 1)
  assert.equal(snap.archives, 1)
})

test('期望值门禁：大收益可折叠，小收益/高回读/活跃工作更保守', () => {
  const profitable = evaluateCompressionValue({ savedTokens: 5000, latestTokens: 100000, qOffload: 0.1 })
  assert.equal(profitable.profitable, true)
  assert.ok(profitable.net > 0)
  const tiny = evaluateCompressionValue({ savedTokens: 50, latestTokens: 100000, qOffload: 0.1 })
  assert.equal(tiny.profitable, false)
  const highQ = evaluateCompressionValue({ savedTokens: 1000, latestTokens: 100000, qOffload: 0.85 })
  const lowQ = evaluateCompressionValue({ savedTokens: 1000, latestTokens: 100000, qOffload: 0.1 })
  assert.ok(highQ.net < lowQ.net)
  const active = evaluateCompressionValue({ savedTokens: 1000, latestTokens: 100000, qOffload: 0.1, activeWork: true })
  assert.ok(active.net < lowQ.net)
})

test('L4 物理刹车：输出预留与 append-only-pressure', () => {
  assert.equal(resolveOutputReserve({ windowTokens: 262144, outputReserveTokens: 128000 }), 128000)
  assert.equal(resolveOutputReserve({ windowTokens: 64000, outputReserveTokens: 128000 }), 16000)
  const margin = computeBrakingMargin({ readHardCapTokens: 12000, windowTokens: 262144, stepP90: 2000 })
  assert.equal(margin, 12000)
  const burstMargin = computeBrakingMargin({ readHardCapTokens: 12000, windowTokens: 262144, stepP90: 15000 })
  assert.equal(burstMargin, 24000)
  const est = new SessionEstimators()
  est.observeStep(100000)
  est.observeStep(102000)
  const near = evaluateBraking({ totalTokens: 250000, outputTokens: 5000, windowTokens: 262144, policy: resolvePolicyConfig({}), estimators: est })
  assert.equal(near.brake, true)
  assert.ok(near.effectiveLimit < 262144 - 128000)
  const far = evaluateBraking({ totalTokens: 50000, outputTokens: 5000, windowTokens: 262144, policy: resolvePolicyConfig({}), estimators: est })
  assert.equal(far.brake, false)
})

test('回读分页与分层目录', async () => {
  const text = Array.from({ length: 10 }, (_, i) => `line-${i + 1} ` + 'x'.repeat(50)).join('\n')
  const page = paginateText(text, { offset: 3, limit: 2 })
  assert.match(page, /第 3–4 行 \/ 共 10 行/)
  assert.match(page, /3: line-3/)
  assert.match(page, /下一页：offset=5/)
  const col = paginateText('abcdefghij\nklmnopqrst', { offset: 1, limit: 3, column: 4 })
  assert.match(col, /第 4–6 列/)
  assert.match(col, /1: def/)

  const events = [
    { seq: 1, type: 'compaction/prune', data: { shadowedRange: { start: 3, end: 3 }, shadowedSeqs: [3] } },
    { seq: 2, type: 'tool/result', data: { message: { content: [{ type: 'text', text: '[dsh-frugal 原地小切] 旧工具结果已压缩' }] } }, surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 } },
    { seq: 3, type: 'compaction/summary', data: { compactionId: 'cmp-9', summary: '摘要' } },
  ]
  const session = {
    id: 's1',
    snapshotEvents: () => events,
    eventAt: (seq) => events.find((event) => event.seq === seq),
    deriveEventMessage: (event) => event.data?.message,
  }
  const directory = await formatDirectory(session, 's1')
  assert.match(directory, /<penro_directory>/)
  assert.match(directory, /\[cut\] seq 3/)
  assert.match(directory, /\[official\] compactionId=cmp-9/)
})

test.after(async () => {
  await rm(home, { recursive: true, force: true })
})
