/**
 * Frugal 的压缩引擎：继承官方 BasicCompactionEngine，在官方压力/溢出压缩
 * 之前先尝试一次 L2 原地小切，尽量用更小的代价降低上下文，避免官方一次
 * 替换大段历史导致前缀缓存失效。之后仍交给官方引擎做摘要兜底。
 */
import { loadBase } from './adapter.js'
import { resolveLocalCutConfig, runLocalCutMaintenance, recordOfficialCompaction } from '../local-cut.js'
import { resolveReasoningGuardConfig } from '../reasoning-guard.js'
import { resolveStageFoldConfig, runAutoStageFold } from '../stage-fold.js'
import { statsBridge, logDecision } from '../util.js'
import { ENGINE_GENERATION, ENGINE_GENERATION_KEY } from './gate.js'
import { buildDeterministicCompactionSummary, messageTextForCompaction, preSlimCompactionInput, estimateCompactionTokens } from './summary.js'
import { archiveShadow } from '../shadow.js'
import { detectEngineMode } from '../route.js'
import { getPolicyState, getFrugalConfig } from '../policy-state.js'
import { resolvePolicyConfig, evaluateBraking, resolveSessionWindowTokens } from '../economics.js'

const { BasicCompactionEngine } = await loadBase()

function isOverflowError(error) {
  const message = String(error?.message || error || '')
  return /context|overflow|too long|maximum|token limit|context_length|exceeds/i.test(message)
}

export default class FrugalCompactionEngine extends BasicCompactionEngine {
  static inject = BasicCompactionEngine.inject
  static Config = BasicCompactionEngine.Config

  get [ENGINE_GENERATION_KEY]() {
    return ENGINE_GENERATION
  }

  /** gate.js 用它确认当前预设里装的是本代引擎；这里不需要额外决策记录。 */
  recordDecision() {}

  constructor(ctx, config, resolvedConfig) {
    // shell.js 会把规范化后的配置作为第三个参数传入；直接使用它，
    // 避免把原始配置里的 compactionRetries 等旧键交给官方 schema 校验。
    super(ctx, resolvedConfig ?? config)
    this._frugalRawConfig = config
  }

  /**
   * 官方 compaction 的摘要入口：工具轮为主的输入用确定性抽取式摘要，
   * 不调用模型；纯对话输入仍交给官方 BasicCompactionEngine.summarize。
   */
  async summarize(input, agent, signal) {
    const rawConfig = this._frugalRawConfig || {}
    const sessionId = agent?.session?.id
    // 官方摘要前先把原始输入存入 Shadow，便于逐字核对。
    try {
      const rawText = (Array.isArray(input?.messages) ? input.messages : []).map(messageTextForCompaction).join('\n\n')
      if (rawText) await archiveShadow(rawText, { kind: 'official-raw', sessionId })
    } catch { /* backup is best-effort */ }
    const policyMode = getPolicyState().engineMode
    const configuredMode = ['auto', 'local', 'cloud'].includes(rawConfig.engineMode)
      ? rawConfig.engineMode
      : (['auto', 'local', 'cloud'].includes(policyMode) ? policyMode : 'auto')
    // auto 时按网关地址做代理缓存检测：本地代理 → local（确定性摘要），直连云端 → auto。
    const detected = configuredMode === 'auto'
      ? detectEngineMode({ baseUrl: process.env.COMMANDCODE_BASE_URL || process.env.OPENAI_BASE_URL || '' })
      : configuredMode
    const engineMode = configuredMode === 'auto' ? (detected === 'local' ? 'local' : 'auto') : configuredMode
    if (rawConfig.deterministicSummary !== false && engineMode !== 'cloud') {
      try {
        // engineMode=local 时即使纯对话也强制确定性摘要，完全不调用摘要模型；
        // auto 只对工具轮为主的输入做确定性摘要；cloud 始终走官方模型摘要。
        const deterministic = buildDeterministicCompactionSummary(input, { maxChars: 4000, force: engineMode === 'local' })
        if (deterministic) {
          void logDecision({ sessionId, layer: 'official', action: 'summarize', deterministic: true, engineMode, provider: deterministic.provider, model: deterministic.model })
          return deterministic
        }
      } catch { /* fall through to official summarizer */ }
    }
    const windowTokens = Number(this.config?.contextWindow) || Number(agent?.session?.header?.contextWindow) || 1048576
    let prepared = input
    let slimmed = false
    if (estimateCompactionTokens(input) > Math.floor(windowTokens * 0.82)) {
      prepared = preSlimCompactionInput(input, Math.min(120000, Math.floor(windowTokens * 0.5)))
      slimmed = true
    }
    const callSuper = async (nextInput) => {
      if (rawConfig.summaryProvider || rawConfig.summaryModel) {
        const config = {
          ...this.config,
          ...(rawConfig.summaryProvider ? { summarizationProvider: rawConfig.summaryProvider } : {}),
          ...(rawConfig.summaryModel ? { summarizationModel: rawConfig.summaryModel } : {}),
        }
        return super.summarize.call(Object.create(this, { config: { value: config } }), nextInput, agent, signal)
      }
      return super.summarize(nextInput, agent, signal)
    }
    try {
      const result = await callSuper(prepared)
      void logDecision({ sessionId, layer: 'official', action: 'summarize', deterministic: false, provider: result?.provider, model: result?.model })
      return result
    } catch (error) {
      if (!slimmed && isOverflowError(error)) {
        void logDecision({ sessionId, layer: 'official', action: 'overflow-retry', message: String(error?.message || error).slice(0, 200) })
        const result = await callSuper(preSlimCompactionInput(input, 64000))
        void logDecision({ sessionId, layer: 'official', action: 'summarize', deterministic: false, provider: result?.provider, model: result?.model, retried: true })
        return result
      }
      throw error
    }
  }

  async compactIfNeeded(agent, trigger, signal) {
    if (!signal?.aborted && (trigger === 'pressure' || trigger === 'context-overflow')) {
      try {
        const measured = this.ctx.tokenMeter?.measure?.(agent.session)
        const totalTokens = Number(measured?.totalTokens) || 0
        // 本条目是独立的 loader 条目，自身 config 永远为空；必须读取主插件写入的用户设置，
        // 不能再用 resolveXxxConfig({}) 的默认阈值在用户设置之上二次压缩。
        const shared = getFrugalConfig() || {}
        const localCut = resolveLocalCutConfig(shared.localCut || {})
        const stageFold = resolveStageFoldConfig(shared.stageFold || {})
        const policy = resolvePolicyConfig(shared.policy || {})
        const reasoningGuard = resolveReasoningGuardConfig(shared.reasoningGuard || {})
        const folding = { structured: shared.folding?.structured !== false }
        const overflow = trigger === 'context-overflow'
        // 压力触发每个 pre-step 都会来一次，但官方压缩只有在接近窗口上限时才真正需要：
        // 以物理刹车线（窗口 - 输出预留 - 余量）和用户的 localCut.minTokens 取高者作为预压缩门槛，
        // 平时不预先小切，把上下文留给模型；溢出时仍然立即预压缩兜底。
        const windowTokens = resolveSessionWindowTokens(agent, policy)
        let pressureLine = Math.floor(windowTokens * 0.8)
        try {
          pressureLine = evaluateBraking({
            totalTokens: 0,
            outputTokens: 0,
            windowTokens,
            outputReserveTokens: policy.outputReserveTokens,
            policy,
          }).effectiveLimit
        } catch { /* 估算失败时退回 80% 窗口 */ }
        const gate = overflow ? 0 : Math.max(Number(localCut.minTokens) || 0, pressureLine)
        if (overflow || totalTokens >= gate) {
          try {
            await runAutoStageFold(this.ctx, agent, {
              stageFold: overflow ? { ...stageFold, auto: true } : stageFold,
              reasoningGuard,
              folding,
            }, {
              allowRunning: true,
              mode: 'engine-precompact',
              recordStageFold: (entry) => statsBridge.recordStageFold?.(entry),
              logger: this.ctx.logger,
            })
          } catch {
            /* 自动阶段折叠失败不影响后续小切与官方压缩 */
          }
          await runLocalCutMaintenance(this.ctx, agent, {
            localCut,
            reasoningGuard,
            folding,
          }, {
            allowRunning: true,
            mode: 'engine-precompact',
            minTokens: overflow ? 0 : localCut.minTokens,
            maxPerRun: 6,
            recordCut: (entry) => statsBridge.recordCut?.(entry),
            logger: this.ctx.logger,
          })
        }
      } catch {
        /* 预压缩失败不影响官方压缩兜底 */
      }
    }
    const result = await super.compactIfNeeded(agent, trigger, signal)
    try { recordOfficialCompaction(agent?.session?.id, Date.now()) } catch { /* ignore */ }
    return result
  }
}
