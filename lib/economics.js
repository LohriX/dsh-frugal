/**
 * L1 入站归档的动态经济学。
 *
 * 与 live-compact 的 computeBashIngressThreshold / shouldOffloadMeasuredIngress
 * 对齐：阈值不是固定字符数，而是按费率（输入/缓存读/输出）、缓存写入成本、
 * 当前上下文规模、carry 步数与回读概率 qOffload 在线估算。
 *
 * 直观解释：
 * - 上下文越大、缓存读越便宜，归档越划算 → 阈值越低；
 * - 回读越频繁（qOffload 越高），归档越不划算 → 阈值越高；
 * - 输出越贵、缓存写入越贵，重做一轮的代价越高 → 阈值越高。
 */
import { clampNumber } from './util.js'

export const DEFAULT_ECONOMICS = {
  rates: [1, 0.1, 4],
  cacheWriteMultiplier: 1,
  readHardCapTokens: 12000,
  bashHardCapTokens: 4000,
  previewTokens: 650,
  carrySteps: 2,
  qOffload: 0.1,
  minQ: 0.02,
  maxQ: 0.85,
  qReadbackStep: 0.1,
  qDecayStep: 0.02,
  errorMinTokens: 8000,
}

// 与 live-compact 1.3.5 的 POLICY_PRIORS 对齐：重做一轮的往返开销按实测中位数取值。
export const ROUNDTRIP_OUT_TOKENS = 350
export const ROUNDTRIP_IN_TOKENS = 400
export const DEFAULT_RELOAD_SLICE_TOKENS = 1000
export const PREVIEW_METADATA_FLOOR_TOKENS = 90

export function resolveEconomicsConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const ratesInput = Array.isArray(input.rates) ? input.rates : DEFAULT_ECONOMICS.rates
  const rates = [0, 1, 2].map((index) => {
    const value = Number(ratesInput[index])
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_ECONOMICS.rates[index]
  })
  return {
    rates,
    cacheWriteMultiplier: clampNumber(input.cacheWriteMultiplier, 0.1, 10, DEFAULT_ECONOMICS.cacheWriteMultiplier),
    readHardCapTokens: Math.round(clampNumber(input.readHardCapTokens, 1000, 2000000, DEFAULT_ECONOMICS.readHardCapTokens)),
    bashHardCapTokens: Math.round(clampNumber(input.bashHardCapTokens, 1000, 2000000, DEFAULT_ECONOMICS.bashHardCapTokens)),
    previewTokens: Math.round(clampNumber(input.previewTokens, 100, 100000, DEFAULT_ECONOMICS.previewTokens)),
    carrySteps: Math.round(clampNumber(input.carrySteps, 0, 100, DEFAULT_ECONOMICS.carrySteps)),
    qOffload: clampNumber(input.qOffload, 0.01, 0.99, DEFAULT_ECONOMICS.qOffload),
    minQ: clampNumber(input.minQ, 0.01, 0.5, DEFAULT_ECONOMICS.minQ),
    maxQ: clampNumber(input.maxQ, 0.5, 0.99, DEFAULT_ECONOMICS.maxQ),
    qReadbackStep: clampNumber(input.qReadbackStep, 0, 0.5, DEFAULT_ECONOMICS.qReadbackStep),
    qDecayStep: clampNumber(input.qDecayStep, 0, 0.5, DEFAULT_ECONOMICS.qDecayStep),
    errorMinTokens: Math.round(clampNumber(input.errorMinTokens, 1000, 200000, DEFAULT_ECONOMICS.errorMinTokens)),
  }
}

/** 重做一轮（重新读取/重跑）的缓存等价成本。 */
export function computeReworkCost(rates, cacheWriteMultiplier, latestTokens, itemTokens = 0) {
  const [rIn, rCached, rOut] = rates
  const rC = Math.max(1e-9, rCached)
  const kOut = rOut / rC
  const kIn = (rIn * cacheWriteMultiplier) / rC
  const kRewrite = Math.max(0, kIn - 1)
  return Math.max(1, Math.round(
    Math.max(0, latestTokens) +
    kOut * ROUNDTRIP_OUT_TOKENS +
    kRewrite * ROUNDTRIP_IN_TOKENS +
    kIn * Math.max(0, itemTokens),
  ))
}

/** 动态入站阈值（token）。 */
export function computeIngressThreshold({
  rates = DEFAULT_ECONOMICS.rates,
  cacheWriteMultiplier = 1,
  latestTokens = 0,
  carrySteps = 0,
  previewTokens = DEFAULT_ECONOMICS.previewTokens,
  qOffload = DEFAULT_ECONOMICS.qOffload,
  readHardCapTokens = DEFAULT_ECONOMICS.readHardCapTokens,
} = {}) {
  const [rIn, rCached] = rates
  const rC = Math.max(1e-9, rCached)
  const kRt = computeReworkCost(rates, cacheWriteMultiplier, latestTokens, DEFAULT_RELOAD_SLICE_TOKENS)
  const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carrySteps)
  const raw = previewTokens + (Math.max(0, Math.min(1, qOffload)) * kRt) / Math.max(1e-9, carryFactor)
  return Math.min(readHardCapTokens, Math.max(2 * previewTokens, Math.round(raw)))
}

/** 按实测预览大小判断归档是否划算（与 live-compact 的 measured ingress 判定对齐）。 */
export function shouldOffloadMeasuredIngress({
  rates = DEFAULT_ECONOMICS.rates,
  cacheWriteMultiplier = 1,
  latestTokens = 0,
  carrySteps = 0,
  totalTokens = 0,
  previewTokens = DEFAULT_ECONOMICS.previewTokens,
  contentPreviewTokens,
  qOffload = DEFAULT_ECONOMICS.qOffload,
  readHardCapTokens = DEFAULT_ECONOMICS.readHardCapTokens,
} = {}) {
  const D = totalTokens - previewTokens
  if (D <= 0) return false
  const floorBase = measuredPreviewFloorBase(previewTokens, contentPreviewTokens)
  if (totalTokens < 2 * floorBase) return false
  const kRt = computeReworkCost(rates, cacheWriteMultiplier, latestTokens, Math.min(totalTokens, readHardCapTokens))
  const rC = Math.max(1e-9, rates[1])
  const carryFactor = (rates[0] * cacheWriteMultiplier) / rC + Math.max(0, carrySteps)
  return D * carryFactor > Math.max(0, Math.min(1, qOffload)) * kRt
}

/** 与 live-compact 的 measuredPreviewFloorBase 对齐：内容预览之外还要留出元数据下限。 */
export function measuredPreviewFloorBase(actualPreviewTokens, contentPreviewTokens) {
  return contentPreviewTokens !== undefined
    ? Math.max(actualPreviewTokens, contentPreviewTokens + PREVIEW_METADATA_FLOOR_TOKENS)
    : actualPreviewTokens
}

/** 新建一份会话级 L1 经济学状态（含 qOffload 与 carrySteps）。 */
export function createEconomicsState(config = DEFAULT_ECONOMICS) {
  const resolved = resolveEconomicsConfig(config)
  return {
    latestTokens: 0,
    carrySteps: 0,
    qOffload: resolved.qOffload,
    archived: 0,
    readbacks: 0,
  }
}

/** 回读会提高 qOffload（归档更不划算）；连续未回读会缓慢降低 qOffload（归档更划算）。 */
export function updateQOffload(q, { readback = false, steps = 0 } = {}, config = DEFAULT_ECONOMICS) {
  let next = Number.isFinite(Number(q)) ? Number(q) : config.qOffload
  if (readback) next += config.qReadbackStep
  if (steps > 0) next -= config.qDecayStep * steps
  return Math.min(config.maxQ, Math.max(config.minQ, next))
}

// ===== Penro 期望值经济学（原 lib/penro.js，合并至此） =====
/**
 * Penro 期望值经济学（改编自 live-compact 1.3.5 / Penro Loop v1.2.0 的思路）。
 *
 * 与 live-compact 的 SessionEstimators + PolicyController 对齐：
 * - 在线估计复用周期 τ、回读概率 q、步长分位数、摘要/折叠保留比例；
 * - 用缓存等价成本判断一次折叠/小切是否真的净省 token；
 * - 活跃工作滞回（activeWorkHysteresis）让任务进行中的压缩更保守；
 * - 物理刹车：接近窗口上限时提前归档新输出，避免触发官方大压缩。
 *
 * 纯函数 + 轻量状态类，不读写文件、不调用模型。
 */


export const POLICY_PRIORS = {
  // 复用周期 τ（步）
  INIT_REUSE_TAU: 10,
  TAU_MIN: 4,
  TAU_MAX: 40,
  TAU_MAX_STEP_DELTA: 8,
  EWMA_TAU_ALPHA: 0.25,
  ARCHIVE_MISS_BOOST: 1.35,
  // 步长分位数
  INIT_STEP_DELTAS: [480, 915, 1584, 2024],
  DELTA_WINDOW_LEN: 20,
  // 回读概率 q（Beta-Binomial）
  INIT_OFFLOAD_ALPHA: 1,
  INIT_OFFLOAD_BETA: 9,
  OFFLOAD_MAX_EFFECTIVE_N: 20,
  OFFLOAD_Q_MAX: 0.85,
  MAX_CARRY_STEPS: 128,
  // 摘要/折叠输出与保留比例
  INIT_COMPACT_OUT: 1000,
  COMPACT_OUT_MIN: 300,
  COMPACT_OUT_MAX: 4500,
  INIT_SUMMARY_RATIO: 0.08,
  SUMMARY_RATIO_MIN: 0.03,
  SUMMARY_RATIO_MAX: 0.35,
  INIT_FOLD_RATIO: 0.4,
  FOLD_RATIO_MIN: 0.15,
  FOLD_RATIO_MAX: 0.7,
  EWMA_RATIO_ALPHA: 0.3,
  // 策略
  DEFAULT_ACTIVE_WORK_HYSTERESIS: 2,
  DEFAULT_CLIFF_MULT: 2,
  FOLD_OUTPUT_CAP: 4500,
  ROUNDTRIP_IN_TOKENS,
  ROUNDTRIP_OUT_TOKENS,
  DEFAULT_RELOAD_SLICE_TOKENS,
  USER_TURN_PADDING: 400,
  // 物理刹车
  MAX_BRAKING_READS: 2,
  MAX_BRAKING_FRACTION: 0.35,
  BRAKING_P90_MULT: 2,
  DEFAULT_OUTPUT_RESERVE_TOKENS: 128000,
  DEFAULT_WINDOW_TOKENS: 262144,
}

export const DEFAULT_POLICY = {
  enabled: true,
  preset: 'paper-v1',
  lambda: 1,
  activeWorkHysteresis: POLICY_PRIORS.DEFAULT_ACTIVE_WORK_HYSTERESIS,
  cliffMult: POLICY_PRIORS.DEFAULT_CLIFF_MULT,
  outputReserveTokens: POLICY_PRIORS.DEFAULT_OUTPUT_RESERVE_TOKENS,
  windowTokens: 0,
  brakingEnabled: true,
  foldEnabled: true,
  cutEnabled: true,
  minNetValue: 1,
}

const PRESETS = {
  latest: { lambda: 1, activeWorkHysteresis: 2, cliffMult: 2, foldRatio: 0.4 },
  'paper-v1': { lambda: 1, activeWorkHysteresis: 2, cliffMult: 2, foldRatio: 0.4 },
  vnext: { lambda: 1.1, activeWorkHysteresis: 1.8, cliffMult: 1.8, foldRatio: 0.38 },
  experimental: { lambda: 1.2, activeWorkHysteresis: 1.5, cliffMult: 1.5, foldRatio: 0.35 },
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function resolvePolicyConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const presetName = typeof input.preset === 'string' && PRESETS[input.preset] ? input.preset : DEFAULT_POLICY.preset
  const preset = PRESETS[presetName]
  return {
    enabled: input.enabled !== false,
    preset: presetName,
    lambda: clampNumber(input.lambda, 0.1, 10, preset.lambda),
    activeWorkHysteresis: clampNumber(input.activeWorkHysteresis, 1, 5, preset.activeWorkHysteresis),
    cliffMult: clampNumber(input.cliffMult, 1, 10, preset.cliffMult),
    outputReserveTokens: Math.round(clampNumber(input.outputReserveTokens, 0, 1000000, DEFAULT_POLICY.outputReserveTokens)),
    windowTokens: Math.round(clampNumber(input.windowTokens, 0, 10000000, DEFAULT_POLICY.windowTokens)),
    brakingEnabled: input.brakingEnabled !== false,
    foldEnabled: input.foldEnabled !== false,
    cutEnabled: input.cutEnabled !== false,
    minNetValue: clampNumber(input.minNetValue, 0, 1000000, DEFAULT_POLICY.minNetValue),
    firstStepPrefix: input.firstStepPrefix === true,
    firstStepPrefixText: typeof input.firstStepPrefixText === 'string' && input.firstStepPrefixText.trim()
      ? input.firstStepPrefixText.trim().slice(0, 2000)
      : '',
    engineMode: ['auto', 'local', 'cloud'].includes(input.engineMode) ? input.engineMode : 'auto',
  }
}

/**
 * 活跃工作滞回状态机：工具调用/用户新请求 → active；连续 idleSteps 个
 * 无工具调用的最终回答，或超过 hysteresisSteps 步没有新工具调用 → 退出 active。
 */
export class ActiveWorkTracker {
  constructor(options = {}) {
    this.hysteresisSteps = Math.max(1, Math.floor(Number(options.hysteresisSteps) || 2))
    this.idleSteps = Math.max(1, Math.floor(Number(options.idleSteps) || 2))
    this.active = false
    this.step = 0
    this.lastToolStep = -Infinity
    this.quietSteps = 0
  }

  observeStep({ toolCall = false, userTurn = false, finalAnswer = false } = {}) {
    this.step += 1
    if (toolCall || userTurn) {
      this.active = true
      this.lastToolStep = this.step
      this.quietSteps = 0
    } else if (finalAnswer) {
      this.quietSteps += 1
      if (this.quietSteps >= this.idleSteps) this.active = false
    } else if (this.active && this.step - this.lastToolStep > this.hysteresisSteps) {
      this.active = false
    }
    return this.active
  }

  isActive() {
    return this.active
  }

  snapshot() {
    return {
      active: this.active,
      step: this.step,
      lastToolStep: Number.isFinite(this.lastToolStep) ? this.lastToolStep : null,
      hysteresisSteps: this.hysteresisSteps,
      idleSteps: this.idleSteps,
    }
  }
}

/** 固定压缩成本（缓存等价 token）：压缩轮输入 + 摘要输出 + 后缀 KV 重写。 */
export function computeFixedCompactionCost(
  rates = DEFAULT_ECONOMICS.rates,
  cacheWriteMultiplier = 1,
  inputAfter = 0,
  compactOutputTokens = POLICY_PRIORS.INIT_COMPACT_OUT,
  suffixRewriteTokens = 0,
) {
  const [rIn, rCached, rOut] = rates
  const rC = Math.max(1e-9, rCached)
  const kOut = rOut / rC
  const kRewrite = Math.max(0, (rIn * cacheWriteMultiplier - rCached) / rC)
  return Math.max(
    1,
    Math.round(Math.max(0, inputAfter) + kOut * Math.max(0, compactOutputTokens) + kRewrite * Math.max(0, suffixRewriteTokens)),
  )
}

/** 会话级在线估计器：τ、q、步长分位、摘要/折叠保留比例。 */
export class SessionEstimators {
  constructor() {
    this.tau = POLICY_PRIORS.INIT_REUSE_TAU
    this.baseTau = POLICY_PRIORS.INIT_REUSE_TAU
    this.deltas = [...POLICY_PRIORS.INIT_STEP_DELTAS]
    this.offloadAlpha = POLICY_PRIORS.INIT_OFFLOAD_ALPHA
    this.offloadBeta = POLICY_PRIORS.INIT_OFFLOAD_BETA
    this.ewmaCompactOut = POLICY_PRIORS.INIT_COMPACT_OUT
    this.ewmaSummaryRatio = POLICY_PRIORS.INIT_SUMMARY_RATIO
    this.ewmaFoldRatio = POLICY_PRIORS.INIT_FOLD_RATIO
    this.prevLatest = undefined
    this.stageCalls = 0
    this.doneCompactions = 0
    this.archiveMisses = 0
    this.archives = 0
    this.readbacks = 0
    this.lastStepTokens = 0
    this.activeWork = false
  }

  /** 观察一次 assistant usage 的上下文规模，更新步长分位。 */
  observeStep(totalTokens) {
    const value = Number(totalTokens)
    if (!Number.isFinite(value) || value <= 0) return
    if (this.prevLatest !== undefined) {
      const delta = Math.max(0, value - this.prevLatest)
      if (delta > 0) {
        this.deltas.push(delta)
        if (this.deltas.length > POLICY_PRIORS.DELTA_WINDOW_LEN) this.deltas.shift()
        this.lastStepTokens = delta
      }
    }
    this.prevLatest = value
    this.stageCalls += 1
  }

  /** 观察一次归档（未回读）：q 的 Beta 计数 +1。 */
  observeArchive() {
    this.archives += 1
    this.offloadBeta += 1
    this._capOffloadSamples()
  }

  /** 观察一次回读：q 的 Alpha 计数 +1，复用周期 τ 上调。 */
  observeReadback() {
    this.readbacks += 1
    this.archiveMisses += 1
    this.offloadAlpha += 1
    this._capOffloadSamples()
    this.tau = clamp(this.tau * POLICY_PRIORS.ARCHIVE_MISS_BOOST, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX)
  }

  _capOffloadSamples() {
    const total = this.offloadAlpha + this.offloadBeta
    if (total > POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N) {
      const scale = POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N / total
      this.offloadAlpha *= scale
      this.offloadBeta *= scale
    }
  }

  /** 观察一次官方摘要：更新摘要输出与保留比例。 */
  observeCompaction(outputTokens, inputTokens = 0) {
    const out = Number(outputTokens)
    if (Number.isFinite(out) && out > 0) {
      this.doneCompactions += 1
      this.ewmaCompactOut = clamp(
        this.ewmaCompactOut * (1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) + out * POLICY_PRIORS.EWMA_RATIO_ALPHA,
        POLICY_PRIORS.COMPACT_OUT_MIN,
        POLICY_PRIORS.COMPACT_OUT_MAX,
      )
      const input = Number(inputTokens)
      if (Number.isFinite(input) && input > 0) {
        const ratio = out / input
        this.ewmaSummaryRatio = clamp(
          this.ewmaSummaryRatio * (1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) + ratio * POLICY_PRIORS.EWMA_RATIO_ALPHA,
          POLICY_PRIORS.SUMMARY_RATIO_MIN,
          POLICY_PRIORS.SUMMARY_RATIO_MAX,
        )
      }
    }
  }

  /** 观察一次阶段折叠：更新折叠保留比例。 */
  observeFold(outputTokens, inputTokens = 0) {
    const out = Number(outputTokens)
    const input = Number(inputTokens)
    if (Number.isFinite(out) && out > 0 && Number.isFinite(input) && input > 0) {
      const ratio = out / input
      this.ewmaFoldRatio = clamp(
        this.ewmaFoldRatio * (1 - POLICY_PRIORS.EWMA_RATIO_ALPHA) + ratio * POLICY_PRIORS.EWMA_RATIO_ALPHA,
        POLICY_PRIORS.FOLD_RATIO_MIN,
        POLICY_PRIORS.FOLD_RATIO_MAX,
      )
    }
  }

  /** 当前回读概率 q（Beta-Binomial 后验均值）。 */
  get qOffload() {
    const total = this.offloadAlpha + this.offloadBeta
    if (total <= 0) return DEFAULT_ECONOMICS.qOffload
    return clamp(this.offloadAlpha / total, 0.01, POLICY_PRIORS.OFFLOAD_Q_MAX)
  }

  /** 经过 steps 步后仍会复用某段上下文的概率。 */
  reuseProbability(steps = 0) {
    const n = Math.max(0, Number(steps) || 0)
    return Math.exp(-n / Math.max(1, this.tau))
  }

  /** 步长分位数（0–1）。 */
  stepQuantile(p = 0.9) {
    const sorted = [...this.deltas].sort((a, b) => a - b)
    if (sorted.length === 0) return 0
    const index = clamp(Math.floor(p * (sorted.length - 1)), 0, sorted.length - 1)
    return sorted[index]
  }

  expectedCompactionOutput() {
    return this.ewmaCompactOut
  }

  expectedSummaryOutput(inputTokens) {
    return clamp(
      Math.round(Math.max(0, inputTokens) * this.ewmaSummaryRatio),
      POLICY_PRIORS.COMPACT_OUT_MIN,
      POLICY_PRIORS.COMPACT_OUT_MAX,
    )
  }

  expectedFoldOutput(inputTokens) {
    return clamp(
      Math.round(Math.max(0, inputTokens) * this.ewmaFoldRatio),
      1,
      POLICY_PRIORS.FOLD_OUTPUT_CAP,
    )
  }

  snapshot() {
    return {
      tau: Number(this.tau.toFixed(3)),
      qOffload: Number(this.qOffload.toFixed(4)),
      stepP90: this.stepQuantile(0.9),
      lastStepTokens: this.lastStepTokens,
      ewmaCompactOut: Math.round(this.ewmaCompactOut),
      ewmaSummaryRatio: Number(this.ewmaSummaryRatio.toFixed(4)),
      ewmaFoldRatio: Number(this.ewmaFoldRatio.toFixed(4)),
      archives: this.archives,
      readbacks: this.readbacks,
      doneCompactions: this.doneCompactions,
      activeWork: this.activeWork,
    }
  }
}

/**
 * 期望值判断：一次折叠/小切是否净省。
 * benefit = savedTokens × carryFactor × λ
 * cost = 固定压缩成本 + q × 重做成本；活跃工作期间成本再乘滞回倍率。
 */
export function evaluateCompressionValue({
  savedTokens = 0,
  latestTokens = 0,
  rates = DEFAULT_ECONOMICS.rates,
  cacheWriteMultiplier = 1,
  carrySteps = DEFAULT_ECONOMICS.carrySteps,
  qOffload = DEFAULT_ECONOMICS.qOffload,
  lambda = 1,
  activeWork = false,
  activeWorkHysteresis = POLICY_PRIORS.DEFAULT_ACTIVE_WORK_HYSTERESIS,
  compactOutputTokens = POLICY_PRIORS.INIT_COMPACT_OUT,
  suffixRewriteTokens = 0,
  reworkItemTokens = 0,
  minNetValue = 1,
  deterministic = true,
} = {}) {
  const [rIn, rCached] = rates
  const rC = Math.max(1e-9, rCached)
  const carryFactor = (rIn * cacheWriteMultiplier) / rC + Math.max(0, carrySteps)
  const benefit = Math.max(0, savedTokens) * carryFactor * Math.max(0.1, lambda)
  // Frugal 的自动折叠/原地小切是确定性摘要，不调用模型：没有摘要输出成本，
  // 只剩后缀 KV 重写成本；只有模型生成的摘要才计入 compactOutputTokens。
  const fixedCost = computeFixedCompactionCost(
    rates,
    cacheWriteMultiplier,
    0,
    deterministic ? 0 : compactOutputTokens,
    suffixRewriteTokens,
  )
  const rework = computeReworkCost(rates, cacheWriteMultiplier, latestTokens, reworkItemTokens)
  const risk = Math.max(0, Math.min(1, qOffload)) * rework
  const hysteresis = activeWork ? Math.max(1, activeWorkHysteresis) : 1
  const cost = (fixedCost + risk) * hysteresis
  const net = benefit - cost
  return {
    benefit: Math.round(benefit),
    cost: Math.round(cost),
    net: Math.round(net),
    carryFactor: Number(carryFactor.toFixed(3)),
    profitable: net >= Math.max(0, minNetValue),
  }
}

/** 阶段折叠的期望值门禁。 */
export function shouldFold(options = {}) {
  return evaluateCompressionValue(options).profitable
}

/** 原地小切的期望值门禁。 */
export function shouldCut(options = {}) {
  return evaluateCompressionValue(options).profitable
}

/** 物理刹车余量：2×readHardCap，且不超过窗口 35%，并覆盖 p90 突发步长。 */
export function computeBrakingMargin({
  readHardCapTokens = DEFAULT_ECONOMICS.readHardCapTokens,
  windowTokens = POLICY_PRIORS.DEFAULT_WINDOW_TOKENS,
  stepP90 = 0,
} = {}) {
  const hardCap = Math.max(1000, Number(readHardCapTokens) || DEFAULT_ECONOMICS.readHardCapTokens)
  const window = Math.max(1000, Number(windowTokens) || POLICY_PRIORS.DEFAULT_WINDOW_TOKENS)
  const p90 = Math.max(0, Number(stepP90) || 0)
  return Math.round(Math.min(
    POLICY_PRIORS.MAX_BRAKING_READS * hardCap,
    window * POLICY_PRIORS.MAX_BRAKING_FRACTION,
    Math.max(hardCap, p90 * POLICY_PRIORS.BRAKING_P90_MULT),
  ))
}

/** 输出预留：256K/262K 窗口保留 128K 输出，小窗口按 25% 收缩。 */
export function resolveOutputReserve({
  windowTokens = POLICY_PRIORS.DEFAULT_WINDOW_TOKENS,
  outputReserveTokens = POLICY_PRIORS.DEFAULT_OUTPUT_RESERVE_TOKENS,
} = {}) {
  const window = Math.max(1000, Number(windowTokens) || POLICY_PRIORS.DEFAULT_WINDOW_TOKENS)
  const reserve = Math.max(0, Number(outputReserveTokens) || 0)
  if (window >= 256000) return Math.min(reserve, 128000)
  return Math.min(reserve, Math.floor(window * 0.25))
}

/**
 * append-only-pressure 预归档判断：原样追加新输出会触线时，提前归档新结果。
 * 返回 { brake, effectiveLimit, margin, reserve, projectedTokens }。
 */
/**
 * 解析当前会话真正生效的上下文窗口（token）。
 * 会话 header 不一定带 contextWindow（持久化 header 只有 id/cwd 等字段），
 * 宿主在 session.requestContext() 上暴露最新路由请求的 contextWindow；
 * 两者都没有时才退回用户配置 policy.windowTokens，最后交由 evaluateBraking 用默认值。
 */
export function resolveSessionWindowTokens(agent, policy = {}) {
  const candidates = [agent?.session?.header?.contextWindow]
  try {
    candidates.push(agent?.session?.requestContext?.()?.contextWindow)
  } catch { /* 忽略：取不到路由窗口时走后续回退 */ }
  candidates.push(policy?.windowTokens)
  for (const value of candidates) {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return 0
}

export function evaluateBraking({
  totalTokens = 0,
  outputTokens = 0,
  windowTokens = 0,
  outputReserveTokens = DEFAULT_POLICY.outputReserveTokens,
  policy = DEFAULT_POLICY,
  estimators = null,
} = {}) {
  const window = Number(windowTokens) || Number(policy?.windowTokens) || POLICY_PRIORS.DEFAULT_WINDOW_TOKENS
  const reserve = resolveOutputReserve({ windowTokens: window, outputReserveTokens })
  const margin = computeBrakingMargin({
    readHardCapTokens: DEFAULT_ECONOMICS.readHardCapTokens,
    windowTokens: window,
    stepP90: estimators?.stepQuantile ? estimators.stepQuantile(0.9) : 0,
  })
  const effectiveLimit = Math.max(1000, window - reserve - margin)
  const projectedTokens = Math.max(0, Number(totalTokens) || 0) + Math.max(0, Number(outputTokens) || 0) + POLICY_PRIORS.USER_TURN_PADDING
  const brake = policy?.brakingEnabled !== false && projectedTokens > effectiveLimit
  return { brake, effectiveLimit, margin, reserve, projectedTokens, window }
}
