/**
 * 推理前缀保护：避免原地小切/阶段折叠改写带加密/签名推理的历史。
 *
 * 与 live-compact 的 appendOnlyReasoningGuard 语义对齐：
 * - 助手消息含 redacted_thinking、带非空 signature/encrypted/redacted 字段的块，
 *   或任何非 text/tool-call/reasoning/thinking 块 → 受影响的范围跳过；
 * - 普通 reasoning/thinking 文本块（只有 type/text）不视为受保护；
 * - replayState 只有在 pi-ai v2 且绑定 API（anthropic-messages / responses 系列）
 *   且 reasoning 块带 redacted 或非空 thinkingSignature 时才视为受保护；
 *   openai-completions 的 replayState（如 thinkingSignature: "reasoning_content"）不阻止。
 */
export const DEFAULT_REASONING_GUARD = { enabled: true, mode: 'auto' }

const BOUND_REPLAY_APIS = new Set([
  'anthropic-messages',
  'openai-responses',
  'azure-openai-responses',
  'openai-codex-responses',
  'responses',
  'magpie-responses',
])

function present(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function resolveReasoningGuardConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const mode = ['auto', 'on', 'off'].includes(input.mode)
    ? input.mode
    : (input.enabled === false ? 'off' : 'auto')
  return { enabled: mode !== 'off', mode }
}

/**
 * 三态语义（与 live-compact 的 appendOnlyReasoningGuard 对齐）：
 * - off：不做任何推理前缀保护；
 * - on：始终按受保护推理规则跳过受影响范围；
 * - auto：仅当会话里存在受保护推理或 replayState 时才启用保护。
 */
export function reasoningGuardActive(config, session) {
  if (!config || config.enabled === false || config.mode === 'off') return false
  if (config.mode === 'on') return true
  return sessionHasProtectedReasoning(session) || sessionHasReplayState(session)
}

/**
 * 与 live-compact 的 protectedReplay 对齐：只有绑定 API 的 pi-ai v2 回放状态里
 * 带签名或 redacted 的 reasoning 块才受保护。普通 replayState 不阻止压缩。
 */
export function messageHasProtectedReplay(message) {
  const source = message?.source
  const replay = source?.replayState
  const response = replay?.response
  if (source?.kind !== 'model' || response?.kind !== 'pi-ai' || response?.version !== 2) return false
  if (!BOUND_REPLAY_APIS.has(response.api)) return false
  if (!present(source.provider) || !present(source.model)) return false
  if (response.provider !== source.provider || response.model !== source.model) return false
  const content = Array.isArray(message.content) ? message.content : []
  if (!Array.isArray(replay.blocks) || replay.blocks.length !== content.length) return false
  if (!replay.blocks.every((block, index) => block && block.type === content[index]?.type)) return false
  return replay.blocks.some((block) => block.type === 'reasoning' &&
    (block.redacted === true || present(block.thinkingSignature)))
}

export function messageHasProtectedReasoning(message) {
  if (!message || typeof message !== 'object') return false
  if (messageHasProtectedReplay(message)) return true
  const content = message.content
  if (!Array.isArray(content)) return false
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'redacted_thinking') return true
    if (block.type === 'thinking') {
      if (present(block.signature)) return true
      continue
    }
    if (block.type === 'reasoning') {
      if (block.redacted === true || block.encrypted === true || present(block.encrypted) ||
          present(block.encrypted_content) || present(block.encryptedContent) ||
          present(block.signature) || present(block.thinkingSignature)) return true
      continue
    }
    if (block.type === 'text' || block.type === 'tool-call') {
      if (block.redacted === true || block.encrypted === true || present(block.encrypted) ||
          present(block.signature) || present(block.thoughtSignature) || present(block.textSignature)) return true
      continue
    }
    return true
  }
  return false
}

export function sessionHasReplayState(session) {
  try {
    const events = session.snapshotEvents()
    for (const event of events) {
      if (event?.type !== 'assistant/message') continue
      const message = event.data?.message
      if (message?.replayState !== undefined || message?.source?.replayState !== undefined) return true
    }
  } catch { /* ignore */ }
  return false
}

/** 当前 surface 中是否存在受保护的推理（加密/签名/redacted）。 */
export function sessionHasProtectedReasoning(session) {
  try {
    const nodes = session?.surface?.nodes
    const seqs = nodes ? [...nodes] : session.snapshotEvents().map((event) => event.seq)
    for (const seq of seqs) {
      const event = session.eventAt(seq)
      if (event?.type !== 'assistant/message') continue
      let message
      try { message = session.deriveEventMessage(event) } catch { continue }
      if (messageHasProtectedReasoning(message)) return true
    }
  } catch { /* ignore */ }
  return false
}

export function rangeHasProtectedReasoning(session, seqs) {
  for (const seq of seqs || []) {
    let event
    try { event = session.eventAt(seq) } catch { continue }
    if (event?.type !== 'assistant/message') continue
    let message
    try { message = session.deriveEventMessage(event) } catch { continue }
    if (messageHasProtectedReasoning(message)) return true
  }
  return false
}
