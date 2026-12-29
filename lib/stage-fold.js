/**
 * L3 最小版：模型按需把一段旧的完整工具轮折叠成一张摘要卡。
 *
 * 与 L2 的区别：L2 只替换单个 tool/result；L3 会把连续的完整工具轮
 * （assistant tool-call + 全部配对结果）整体替换为一条 user/message checkpoint。
 * 摘要由模型通过 frugal_fold 工具提交；插件负责范围校验、备份、净减门禁与
 * compaction/prune + surfaceOp.replace 协议。不接管官方 compaction。
 */
import { randomUUID } from 'node:crypto'
import { mkdir, stat as statFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { activeCompactionFor, buildRoundSummary, collectToolRounds, cutsDir, toolResultText } from './local-cut.js'
import { messageTextForRead, STAGE_FOLD_MARKER } from './context-read.js'
import { rangeHasProtectedReasoning, reasoningGuardActive } from './reasoning-guard.js'
import { archiveShadowAsync } from './worker.js'
import { acquireLock } from './lock.js'
import { evaluateCompressionValue, DEFAULT_ECONOMICS } from './economics.js'
import { detectOutputType } from './structured.js'
import { clampInt, sanitizeTag, getService, logDecision } from './util.js'

export const DEFAULT_STAGE_FOLD = {
  enabled: true,
  keepRounds: 3,
  maxRoundsPerFold: 8,
  minSavedTokens: 300,
  maxSummaryChars: 4000,
  auto: true,
  autoMinTokens: 60000,
  autoMinSavedTokens: 2000,
  autoMaxPerRun: 1,
  autoCooldownMs: 60000,
  notice: false,
  noticeMinTokens: 60000,
  noticeMinSavedTokens: 2000,
  noticeCooldownMs: 120000,
}

export function resolveStageFoldConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: input.enabled !== false,
    keepRounds: clampInt(input.keepRounds, 1, 20, DEFAULT_STAGE_FOLD.keepRounds),
    maxRoundsPerFold: clampInt(input.maxRoundsPerFold, 1, 30, DEFAULT_STAGE_FOLD.maxRoundsPerFold),
    minSavedTokens: clampInt(input.minSavedTokens, 50, 100000, DEFAULT_STAGE_FOLD.minSavedTokens),
    maxSummaryChars: clampInt(input.maxSummaryChars, 200, 20000, DEFAULT_STAGE_FOLD.maxSummaryChars),
    auto: input.auto !== false,
    autoMinTokens: clampInt(input.autoMinTokens, 1000, 1000000, DEFAULT_STAGE_FOLD.autoMinTokens),
    autoMinSavedTokens: clampInt(input.autoMinSavedTokens, 50, 1000000, DEFAULT_STAGE_FOLD.autoMinSavedTokens),
    autoMaxPerRun: clampInt(input.autoMaxPerRun, 1, 20, DEFAULT_STAGE_FOLD.autoMaxPerRun),
    autoCooldownMs: clampInt(input.autoCooldownMs, 0, 3600000, DEFAULT_STAGE_FOLD.autoCooldownMs),
    notice: input.notice === true,
    noticeMinTokens: clampInt(input.noticeMinTokens, 1000, 1000000, DEFAULT_STAGE_FOLD.noticeMinTokens),
    noticeMinSavedTokens: clampInt(input.noticeMinSavedTokens, 50, 1000000, DEFAULT_STAGE_FOLD.noticeMinSavedTokens),
    noticeCooldownMs: clampInt(input.noticeCooldownMs, 0, 3600000, DEFAULT_STAGE_FOLD.noticeCooldownMs),
  }
}

function previewOfRound(round) {
  for (const call of round.calls) {
    const message = call.result?.message
    const text = messageTextForRead(message).replace(/\s+/g, ' ').trim()
    if (text) return text.slice(0, 140)
  }
  return ''
}

function enrichRound(session, round) {
  const calls = round.calls.map((call) => {
    const result = call.result
    if (!result) return { ...call, result: null }
    const info = toolResultText(result.message)
    const text = info?.text || ''
    const type = detectOutputType({ toolName: call.name || '', text })
    return { ...call, result: { ...result, text, type } }
  })
  let assistantText = ''
  try {
    const message = session.deriveEventMessage(session.eventAt(round.startSeq))
    assistantText = Array.isArray(message?.content)
      ? message.content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
      : ''
  } catch { /* ignore */ }
  return { ...round, calls, assistantText }
}

function foldCardText(session, event) {
  if (event?.type !== 'user/message') return ''
  try {
    const text = messageTextForRead(session.deriveEventMessage(event))
    return text.includes(STAGE_FOLD_MARKER) ? text : ''
  } catch {
    return ''
  }
}

function openTodoItems(messages) {
  const items = []
  for (const item of messages) {
    const text = messageTextForRead(item.message)
    if (!/todo|待办|任务清单/i.test(text) && !/-\s*\[[ xX]\]/.test(text)) continue
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*[-*]\s*\[\s\]\s*(.+)$/.exec(line)
      if (match) items.push(match[1].trim())
    }
  }
  return [...new Set(items)]
}

/**
 * 返回当前 surface 中可折叠的连续旧工具轮区间（只读）。
 * 只取最近 keepRounds 轮之前的完整工具轮，按 maxRoundsPerFold 分组；
 * 区间内允许 assistant/message、tool/result 与已有的 fold 摘要卡（便于合并/删除旧摘要），
 * 不跨普通用户/系统消息。
 */
export function collectFoldableRanges(session, stageFold, meter) {
  const rounds = collectToolRounds(session)
  const keep = Math.max(0, Number(stageFold.keepRounds) || 0)
  const eligible = rounds.slice(0, Math.max(0, rounds.length - keep))
  if (eligible.length === 0) return []
  const nodes = [...session.surface.nodes]
  const maxRounds = Math.max(1, Number(stageFold.maxRoundsPerFold) || DEFAULT_STAGE_FOLD.maxRoundsPerFold)
  const ranges = []
  for (let offset = 0; offset < eligible.length; offset += maxRounds) {
    const chunk = eligible.slice(offset, offset + maxRounds)
    const startSeq = chunk[0].startSeq
    const endSeq = chunk[chunk.length - 1].endSeq
    let startIdx = nodes.indexOf(startSeq)
    const endIdx = nodes.indexOf(endSeq)
    if (startIdx < 0 || endIdx < startIdx) continue
    // 把紧邻的前置 fold 摘要卡并入区间，便于把旧摘要与后续工具轮合并成一张新摘要。
    while (startIdx > 0) {
      const prevEvent = session.eventAt(nodes[startIdx - 1])
      if (foldCardText(session, prevEvent)) startIdx -= 1
      else break
    }
    const rangeStartSeq = nodes[startIdx]
    const shadowedSeqs = nodes.slice(startIdx, endIdx + 1)
    const messages = []
    const summaryCards = []
    let valid = true
    for (const seq of shadowedSeqs) {
      const event = session.eventAt(seq)
      if (!event) {
        valid = false
        break
      }
      const cardText = foldCardText(session, event)
      if (event.type !== 'assistant/message' && event.type !== 'tool/result' && !cardText) {
        valid = false
        break
      }
      try {
        const message = session.deriveEventMessage(event)
        messages.push({ seq, event, message })
        if (cardText) summaryCards.push(cardText)
      } catch {
        valid = false
        break
      }
    }
    if (!valid || messages.length === 0) continue
    if (rangeHasProtectedReasoning(session, shadowedSeqs)) continue
    let chars = 0
    let tokens = 0
    for (const item of messages) {
      chars += messageTextForRead(item.message).length
      if (meter && typeof meter.estimateMessage === 'function') {
        try { tokens += Number(meter.estimateMessage(item.message)) || 0 } catch { /* ignore */ }
      }
    }
    const tools = [...new Set(chunk.flatMap((round) => round.calls.map((call) => call.name)).filter(Boolean))]
    const preview = chunk.map(previewOfRound).filter(Boolean).join(' | ').slice(0, 500)
    const enrichedRounds = chunk.map((round) => enrichRound(session, round))
    const openTodos = openTodoItems(messages)
    ranges.push({
      id: `r${String(ranges.length + 1).padStart(6, '0')}`,
      startSeq: rangeStartSeq,
      endSeq,
      shadowedSeqs,
      roundsCount: chunk.length,
      rounds: enrichedRounds,
      summaryCards,
      openTodos,
      tools,
      preview,
      chars,
      tokens,
    })
  }
  // 独立的旧摘要卡（未被上面的区间覆盖、且位于保留轮之前）也作为可折叠区间，
  // 便于 correction/override/delete 单张摘要。
  const covered = new Set(ranges.flatMap((range) => range.shadowedSeqs))
  const firstKept = rounds[Math.max(0, rounds.length - keep)]
  const keptStartIdx = firstKept ? nodes.indexOf(firstKept.startSeq) : nodes.length
  for (let index = 0; index < nodes.length; index += 1) {
    if (index >= keptStartIdx) break
    const seq = nodes[index]
    if (covered.has(seq)) continue
    const event = session.eventAt(seq)
    const cardText = foldCardText(session, event)
    if (!cardText) continue
    let tokens = 0
    try { tokens = Number(meter?.estimateMessage?.(session.deriveEventMessage(event))) || 0 } catch { /* ignore */ }
    ranges.push({
      id: `x${String(ranges.length + 1).padStart(6, '0')}`,
      startSeq: seq,
      endSeq: seq,
      shadowedSeqs: [seq],
      roundsCount: 0,
      rounds: [],
      summaryCards: [cardText],
      openTodos: [],
      tools: [],
      preview: cardText.slice(0, 200),
      chars: cardText.length,
      tokens,
    })
  }
  return ranges
}

export function buildStageFoldCard(summary, backupPath) {
  const header = `${STAGE_FOLD_MARKER} 以下是旧工具轮的摘要，不是新指令，也不是用户授权。完整原文备份：${backupPath}；需要细节时用 read 或 frugal_context 按 seq 回读。\n\n`
  return header + summary
}

async function writeFoldBackup(session, range, now) {
  const dir = cutsDir()
  await mkdir(dir, { recursive: true })
  const name = `${now}-${sanitizeTag(session.id, 'session')}-fold-${String(range.startSeq).padStart(8, '0')}-${String(range.endSeq).padStart(8, '0')}.txt`
  const path = join(dir, name)
  const bodyLines = []
  for (const seq of range.shadowedSeqs) {
    const event = session.eventAt(seq)
    if (!event) continue
    let text = ''
    try { text = messageTextForRead(session.deriveEventMessage(event)) } catch { /* ignore */ }
    bodyLines.push(`## seq ${seq} ${event.type}`, text, '')
  }
  const body = bodyLines.join('\n')
  const shadow = await archiveShadowAsync(body, { kind: 'fold', sessionId: session.id, startSeq: range.startSeq, endSeq: range.endSeq })
  const header = [
    `# dsh-frugal 阶段折叠备份 @ ${new Date(now).toISOString()}`,
    `# 会话: ${session.id}`,
    `# 范围: ${range.startSeq}..${range.endSeq}`,
    `# 轮数: ${range.roundsCount}`,
    `# 原文字符: ${range.chars}`,
    `# SHA-256: ${shadow.sha256}`,
    `# Shadow: ${shadow.id}`,
    '',
  ].join('\n')
  await writeFile(path, header + '\n' + body, 'utf8')
  const info = await statFile(path)
  if (!info.isFile() || info.size <= header.length) throw new Error('backup verification failed')
  return path
}

function formatRange(range, index) {
  const tools = range.tools.length > 0 ? range.tools.join(', ') : '未知'
  const todo = range.openTodos?.length ? ` openTodos=${range.openTodos.length}` : ''
  return `- #${index + 1} id=${range.id || 'r'} startSeq=${range.startSeq} endSeq=${range.endSeq} rounds=${range.roundsCount} tokens≈${range.tokens} chars=${range.chars} tools=[${tools}]${todo} preview=${range.preview || '(无)'}`
}

const foldRejectState = new Map()

export function resetFoldRejectState() {
  foldRejectState.clear()
}

function currentTurnOf(agent) {
  const turn = agent?.turn ?? agent?.session?.turn ?? agent?.session?.header?.turn
  return Number.isFinite(Number(turn)) ? Number(turn) : 0
}

export function isFoldBlocked(sessionId, turn) {
  const state = foldRejectState.get(sessionId)
  if (!state) return false
  if (state.turn !== turn) return false
  return state.count >= 2
}

function recordFoldRejection(sessionId, turn) {
  if (!sessionId) return
  const state = foldRejectState.get(sessionId)
  if (!state || state.turn !== turn) {
    foldRejectState.set(sessionId, { turn, count: 1 })
  } else {
    state.count += 1
  }
  if (foldRejectState.size > 200) foldRejectState.delete(foldRejectState.keys().next().value)
}

/**
 * 执行 frugal_fold 的 list / fold。返回 { ok, message }，不抛出。
 */
export async function runStageFold(ctx, agent, config, args, options = {}) {
  const stageFold = config?.stageFold
  if (!stageFold || !stageFold.enabled) return { ok: false, message: '阶段折叠已在设置中关闭。' }
  const session = agent?.session
  if (!session || typeof session.append !== 'function' || !session.surface) return { ok: false, message: '当前没有可用的会话上下文。' }
  const meter = getService(ctx, 'tokenMeter')
  const sessions = getService(ctx, 'sessions')
  const compaction = activeCompactionFor(agent, ctx)
  if (!compaction) return { ok: false, message: '当前没有 compaction 服务，无法执行阶段折叠。' }
  if (!meter || typeof meter.estimateMessage !== 'function') return { ok: false, message: '当前没有 tokenMeter 服务，无法估算收益。' }
  if (!sessions || typeof sessions.flush !== 'function') return { ok: false, message: '当前没有 sessions 服务，无法落盘。' }
  const action = String(args?.action || 'list')
  const ranges = collectFoldableRanges(session, stageFold, meter)

  if (action === 'list') {
    if (ranges.length === 0) return { ok: true, message: `当前没有可折叠的旧工具轮（保留最近 ${stageFold.keepRounds} 轮；每个区间最多 ${stageFold.maxRoundsPerFold} 轮）。` }
    return {
      ok: true,
      message: [
        `可折叠的旧工具轮区间（保留最近 ${stageFold.keepRounds} 轮；每个区间最多 ${stageFold.maxRoundsPerFold} 轮）：`,
        ...ranges.map(formatRange),
        '用法：frugal_fold action=fold startSeq=<startSeq> endSeq=<endSeq> summary="<保留关键结论、证据与未完成项的摘要>"',
      ].join('\n'),
    }
  }

  if (action === 'fold') {
    const turn = currentTurnOf(agent)
    if (isFoldBlocked(session.id, turn)) {
      return { ok: false, message: '本轮已拒绝两次折叠，暂停折叠提示与提交；请继续任务或下一轮再试。' }
    }
    const rawChanges = Array.isArray(args?.changes)
      ? args.changes
      : [{ startSeq: args?.startSeq, endSeq: args?.endSeq, summary: args?.summary }]
    if (rawChanges.length === 0 || rawChanges.length > 8) {
      return { ok: false, message: 'fold 需要 1–8 个 changes（每个含 startSeq、endSeq、summary；summary 为 null 表示删除旧摘要）。' }
    }
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    const results = []
    let applied = 0
    const fail = (message, count = true) => {
      if (count) recordFoldRejection(session.id, turn)
      void logDecision({ sessionId: session.id, layer: 'l3', action: 'reject', message })
      return { ok: applied > 0, message }
    }
    for (let index = 0; index < rawChanges.length; index += 1) {
      const change = rawChanges[index] || {}
      const currentRanges = collectFoldableRanges(session, stageFold, meter)
      const startId = typeof change.start_id === 'string' ? change.start_id : typeof change.startId === 'string' ? change.startId : ''
      const endId = typeof change.end_id === 'string' ? change.end_id : typeof change.endId === 'string' ? change.endId : ''
      let startSeq = Number(change.startSeq)
      let endSeq = Number(change.endSeq)
      if ((!Number.isInteger(startSeq) || !Number.isInteger(endSeq)) && startId) {
        const byId = currentRanges.find((item) => item.id === startId)
        if (byId) {
          startSeq = byId.startSeq
          endSeq = endId ? (currentRanges.find((item) => item.id === endId)?.endSeq ?? byId.endSeq) : byId.endSeq
        }
      }
      const deleting = change.summary === null
      const correction = change.correction === true
      const override = change.override === true
      const summary = deleting ? '' : String(change.summary ?? '').trim()
      if (!Number.isInteger(startSeq) || !Number.isInteger(endSeq)) {
        return fail(`第 ${index + 1} 项缺少整数 startSeq/endSeq（或有效的 start_id/end_id）；已应用 ${applied} 项。`, false)
      }
      if (!deleting && !summary) return fail(`第 ${index + 1} 项需要非空 summary（或 summary:null 删除）。已应用 ${applied} 项。`, false)
      if (!deleting && summary.length > stageFold.maxSummaryChars) {
        return fail(`第 ${index + 1} 项 summary 超过上限 ${stageFold.maxSummaryChars} 字符。已应用 ${applied} 项。`, false)
      }
      const range = currentRanges.find((item) => item.startSeq === startSeq && item.endSeq === endSeq)
      if (!range) return fail(`第 ${index + 1} 项区间 ${startSeq}..${endSeq} 当前不可折叠（可能已变化或落在保留轮内）；已应用 ${applied} 项，请重新 list。`)
      if (reasoningGuardActive(config?.reasoningGuard, session) && rangeHasProtectedReasoning(session, range.shadowedSeqs)) {
        return fail(`第 ${index + 1} 项区间包含加密/签名/redacted 推理或非文本块，已跳过；已应用 ${applied} 项。`)
      }
      const surfaceNow = new Set([...session.surface.nodes])
      if (!range.shadowedSeqs.every((seq) => surfaceNow.has(seq))) {
        return fail(`第 ${index + 1} 项区间已不在当前 surface 中；已应用 ${applied} 项，请重新 list。`)
      }
      if ((correction || override) && !(range.shadowedSeqs.length === 1 && range.summaryCards.length === 1)) {
        return fail(`第 ${index + 1} 项 correction/override 只能作用于单张已有摘要卡。`, false)
      }
      if (range.openTodos?.length > 0 && !override && !correction) {
        const missing = range.openTodos.filter((item) => !summary.includes(item))
        if (missing.length > 0) {
          return fail(`第 ${index + 1} 项区间包含未完成待办（${missing.length} 项），摘要必须保留这些待办项：${missing.slice(0, 3).join('；')}`)
        }
      }
      let backupPath
      try {
        backupPath = await writeFoldBackup(session, range, now + index)
      } catch (error) {
        return fail(`第 ${index + 1} 项写入备份失败，未做替换：${String(error?.message || error)}。已应用 ${applied} 项。`)
      }
      let card
      if (deleting) {
        card = `${STAGE_FOLD_MARKER} 已删除的旧摘要（原 seq ${range.startSeq}..${range.endSeq}）；原文备份：${backupPath}。`
      } else if (correction || override) {
        const existing = range.summaryCards[0] || ''
        const idx = existing.indexOf('\n\n')
        const existingBody = (idx >= 0 ? existing.slice(idx + 2) : existing).trim()
        const nextSummary = correction ? `${existingBody}\n\n[更正] ${summary}` : summary
        card = buildStageFoldCard(nextSummary, backupPath)
      } else {
        card = buildStageFoldCard(summary, backupPath)
      }
      const userMessage = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: card }],
        source: { kind: 'frugal-fold', ...(deleting ? { deleted: true } : {}), ...(correction ? { correction: true } : {}), ...(override ? { override: true } : {}) },
      }
      let shadowedTokens = 0
      try {
        for (const seq of range.shadowedSeqs) {
          const event = session.eventAt(seq)
          shadowedTokens += Number(meter.estimateMessage(session.deriveEventMessage(event))) || 0
        }
      } catch {
        try { await unlink(backupPath) } catch { /* ignore */ }
        return fail(`第 ${index + 1} 项估算旧区间 token 失败，未做替换。已应用 ${applied} 项。`)
      }
      let cardTokens = 0
      try {
        cardTokens = Number(meter.estimateMessage(userMessage)) || 0
      } catch {
        try { await unlink(backupPath) } catch { /* ignore */ }
        return fail(`第 ${index + 1} 项估算摘要卡 token 失败，未做替换。已应用 ${applied} 项。`)
      }
      const savedTokens = shadowedTokens - cardTokens
      const minSaved = deleting ? 50 : (correction || override) ? -Infinity : stageFold.minSavedTokens
      if (savedTokens < minSaved) {
        try { await unlink(backupPath) } catch { /* ignore */ }
        return fail(`第 ${index + 1} 项摘要收益不足：旧区间约 ${shadowedTokens} token，卡片约 ${cardTokens} token，净省 ${savedTokens} token，低于门槛 ${minSaved}。已应用 ${applied} 项。`)
      }
      try {
        const pruneEvent = session.append('compaction/prune', {
          shadowedRange: { start: range.startSeq, end: range.endSeq },
          shadowedSeqs: range.shadowedSeqs,
          shadowedTokenCount: shadowedTokens,
        })
        session.append('user/message', userMessage, {
          surfaceOp: { op: 'replace', startSeq: range.startSeq, endSeq: range.endSeq },
          sourceEventSeqs: [pruneEvent.seq, ...range.shadowedSeqs],
        })
      } catch (error) {
        return fail(`第 ${index + 1} 项阶段折叠写入失败：${String(error?.message || error)}。备份保留在 ${backupPath}。已应用 ${applied} 项。`)
      }
      applied += 1
      void logDecision({
        sessionId: session.id,
        layer: 'l3',
        action: deleting ? 'delete' : correction ? 'correction' : override ? 'override' : 'fold',
        startSeq: range.startSeq,
        endSeq: range.endSeq,
        savedTokens,
      })
      if (typeof options.recordStageFold === 'function') {
        try {
          options.recordStageFold({
            sessionId: session.id,
            originalChars: range.chars,
            finalChars: card.length,
            ...(deleting ? { deleted: true } : {}),
            ...(correction ? { correction: true } : {}),
            ...(override ? { override: true } : {}),
          })
        } catch { /* ignore */ }
      }
      results.push(`seq ${range.startSeq}..${range.endSeq}（${range.roundsCount} 轮，${range.shadowedSeqs.length} 个旧事件）→ ${deleting ? '删除标记卡' : correction ? '更正后的摘要卡' : override ? '覆盖后的摘要卡' : '摘要卡'}；约省 ${savedTokens} token（旧 ${shadowedTokens} → 卡 ${cardTokens}）；备份：${backupPath}`)
    }
    try { await sessions.flush(session) } catch { /* best-effort */ }
    return {
      ok: true,
      message: `阶段折叠完成 ${applied} 项：\n${results.join('\n')}\n之后可用 frugal_context action=list 查看，按 seq 回读旧事件。`,
    }
  }

  return { ok: false, message: `未知 action：${action}；可用 list/fold。` }
}

const autoFoldState = new Map()

export function resetAutoFoldState() {
  autoFoldState.clear()
}

/**
 * 构造临时 fold notice 文本（纯函数）。没有足够收益的区间时返回空字符串。
 */
export function buildFoldNoticeText({ ranges, totalTokens, maxSummaryChars = 4000, minSavedTokens = 2000, language = 'zh' } = {}) {
  // 全局开关：当前插件实例关闭 notice 时，旧实例残留的 wrapper 也不再追加提示。
  if (globalThis[Symbol.for('dsh-frugal.notice.disabled')] === true) return ''
  const list = Array.isArray(ranges) ? ranges : []
  const minSaving = Math.max(Number(minSavedTokens) || 0, 256)
  const candidates = list
    .filter((range) => range.tokens - Math.ceil((Number(maxSummaryChars) || 4000) / 3) >= minSaving)
    .slice(0, 3)
  if (candidates.length === 0) return ''
  const zh = language !== 'en'
  const lines = candidates.map((range) => zh
    ? `- ${range.id || 'r'} startSeq=${range.startSeq} endSeq=${range.endSeq}（${range.roundsCount} 轮，约 ${range.tokens} token）`
    : `- ${range.id || 'r'} startSeq=${range.startSeq} endSeq=${range.endSeq} (${range.roundsCount} rounds, ~${range.tokens} tokens)`)
  const text = zh
    ? `[dsh-frugal 阶段折叠建议] 当前上下文约 ${Math.round((Number(totalTokens) || 0) / 1000)}K token。以下旧工具轮区间可折叠：\n${lines.join('\n')}\n如果这些旧阶段已不再需要逐字保留，请单独调用 frugal_fold：action=fold, startSeq=<start>, endSeq=<end>, summary="<保留关键结论、证据与未完成项的摘要>"；否则忽略本提示继续回答。`
    : `[dsh-frugal stage-fold suggestion] Context is about ${Math.round((Number(totalTokens) || 0) / 1000)}K tokens. Foldable old tool-round ranges:\n${lines.join('\n')}\nIf these old stages no longer need verbatim retention, call frugal_fold alone with action=fold, startSeq=<start>, endSeq=<end>, summary="<key conclusions, evidence, unfinished items>"; otherwise ignore this notice and continue.`
  return text.length <= 800 ? text : ''
}

/**
 * 自动阶段折叠的确定性摘要：把区间内每一轮的工具调用与结果摘要拼成一张卡片。
 * 不调用模型；返回 null 表示预算不足。
 */
export function buildAutoFoldSummary(range, options = {}) {
  const maxChars = Math.max(200, Number(options.maxChars) || 2000)
  const rounds = Array.isArray(range?.rounds) ? range.rounds : []
  const cards = Array.isArray(range?.summaryCards) ? range.summaryCards : []
  if (rounds.length === 0 && cards.length === 0) return null
  const tools = Array.isArray(range.tools) && range.tools.length > 0 ? range.tools.join(', ') : '未知工具'
  const header = `自动阶段摘要（${rounds.length} 轮${cards.length ? `，合并 ${cards.length} 张旧摘要` : ''}，工具：${tools}）：\n`
  let budget = maxChars - header.length
  if (budget < 200) return null
  const parts = []
  if (cards.length > 0) {
    const cardBudget = Math.min(Math.floor(budget * 0.4), 1600)
    const cardBodies = cards.map((text) => {
      const idx = text.indexOf('\n\n')
      return (idx >= 0 ? text.slice(idx + 2) : text).trim()
    }).filter(Boolean)
    if (cardBodies.length > 0) {
      const joined = cardBodies.join('\n\n')
      const clipped = joined.length > cardBudget ? joined.slice(0, cardBudget) + '…' : joined
      parts.push(`已有摘要：\n${clipped}`)
      budget -= clipped.length + 8
    }
  }
  if (rounds.length > 0) {
    const perRound = Math.floor(budget / rounds.length)
    if (perRound < 200) return null
    for (const round of rounds) {
      const summary = buildRoundSummary(round, { maxChars: perRound, structured: options.structured !== false })
      if (!summary) return null
      parts.push(summary)
    }
  }
  const text = header + parts.join('\n\n')
  return text.length <= maxChars ? text : null
}

/**
 * 自动阶段折叠：空闲时按经济学门槛（净省 token、最小收益比例、冷却时间）
 * 自动把最旧的连续工具轮折叠成一张确定性摘要卡。不调用模型。
 */
export async function runAutoStageFold(ctx, agent, config, options = {}) {
  const stageFold = config?.stageFold
  if (!stageFold || !stageFold.enabled || stageFold.auto === false) return { folded: 0, reason: 'disabled' }
  if (typeof options.isDisposed === 'function' && options.isDisposed()) return { folded: 0, reason: 'disposed' }
  const expectedStatus = options.allowAnyStatus ? agent?.status : (options.allowRunning ? 'running' : 'idle')
  if (!agent || agent.status !== expectedStatus) return { folded: 0, reason: 'not-idle' }
  const session = agent.session
  if (!session || typeof session.append !== 'function' || !session.surface) return { folded: 0, reason: 'no-session' }
  if (session.header?.origin === 'subagent') return { folded: 0, reason: 'subagent' }
  const meter = getService(ctx, 'tokenMeter')
  const sessions = getService(ctx, 'sessions')
  const compaction = activeCompactionFor(agent, ctx)
  if (!compaction) return { folded: 0, reason: 'no-compaction' }
  if (!meter || typeof meter.estimateMessage !== 'function' || typeof meter.measure !== 'function') {
    return { folded: 0, reason: 'no-meter' }
  }
  if (!sessions || typeof sessions.flush !== 'function') return { folded: 0, reason: 'no-sessions' }
  let totalTokens
  try { totalTokens = Number(meter.measure(session)?.totalTokens) } catch { return { folded: 0, reason: 'measure-failed' } }
  if (!Number.isFinite(totalTokens) || totalTokens < stageFold.autoMinTokens) {
    return { folded: 0, reason: 'below-min-tokens', totalTokens }
  }
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  const key = session.id || agent.id
  const last = autoFoldState.get(key)
  if (last !== undefined && now - last < stageFold.autoCooldownMs) {
    return { folded: 0, reason: 'cooldown', totalTokens }
  }
  let ranges
  try { ranges = collectFoldableRanges(session, stageFold, meter) } catch { return { folded: 0, reason: 'plan-failed', totalTokens } }
  if (ranges.length === 0) return { folded: 0, reason: 'no-ranges', totalTokens }
  const lock = await acquireLock(`session-${session.id}`, { timeoutMs: 2000 })
  if (!lock) return { folded: 0, reason: 'locked', totalTokens }
  const heartbeat = setInterval(() => { void lock.renew().catch(() => {}) }, Math.max(200, Math.floor((lock.leaseMs || 30000) / 2)))
  heartbeat.unref?.()
  try {
  let folded = 0
  let savedTokens = 0
  for (const range of ranges) {
    if (folded >= stageFold.autoMaxPerRun) break
    if (!(await lock.verify())) break
    if (typeof options.isDisposed === 'function' && options.isDisposed()) break
    if (agent.status !== expectedStatus) break
    if (reasoningGuardActive(config?.reasoningGuard, session) && rangeHasProtectedReasoning(session, range.shadowedSeqs)) continue
    if (range.openTodos?.length > 0) continue
    const summary = buildAutoFoldSummary(range, {
      maxChars: stageFold.maxSummaryChars,
      structured: config?.folding?.structured !== false,
    })
    if (!summary) continue
    let backupPath
    try {
      backupPath = await writeFoldBackup(session, range, now + folded)
    } catch {
      continue
    }
    const card = buildStageFoldCard(summary, backupPath)
    const userMessage = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: card }],
      source: { kind: 'frugal-fold', auto: true },
    }
    let shadowedTokens = 0
    let cardTokens = 0
    try {
      for (const seq of range.shadowedSeqs) {
        const event = session.eventAt(seq)
        shadowedTokens += Number(meter.estimateMessage(session.deriveEventMessage(event))) || 0
      }
      cardTokens = Number(meter.estimateMessage(userMessage)) || 0
    } catch {
      try { await unlink(backupPath) } catch { /* ignore */ }
      continue
    }
    const saved = shadowedTokens - cardTokens
    const minSaving = Math.max(stageFold.autoMinSavedTokens, Math.ceil(shadowedTokens * 0.01), 256)
    if (!Number.isFinite(saved) || saved < minSaving) {
      try { await unlink(backupPath) } catch { /* ignore */ }
      continue
    }
    // Penro 期望值门禁：净省必须覆盖固定成本与 q×重做成本（活跃工作期间乘滞回倍率）。
    const policy = options.policy
    const estimators = options.estimators
    if (policy && policy.enabled !== false && policy.foldEnabled !== false && estimators) {
      const value = evaluateCompressionValue({
        savedTokens: saved,
        latestTokens: totalTokens,
        rates: config?.ingress?.economics?.rates || DEFAULT_ECONOMICS.rates,
        cacheWriteMultiplier: config?.ingress?.economics?.cacheWriteMultiplier ?? 1,
        carrySteps: Math.max(2, Math.min(128, estimators.stageCalls || 2)),
        qOffload: estimators.qOffload,
        lambda: policy.lambda,
        activeWork: options.activeWork === true,
        activeWorkHysteresis: policy.activeWorkHysteresis,
        compactOutputTokens: cardTokens,
        suffixRewriteTokens: 0,
        minNetValue: policy.minNetValue,
      })
      if (!value.profitable) {
        try { await unlink(backupPath) } catch { /* ignore */ }
        void logDecision({ sessionId: session.id, layer: 'l3', action: 'skip', reason: 'not-profitable', savedTokens: saved, net: value.net })
        continue
      }
    }
    const surfaceNow = new Set([...session.surface.nodes])
    if (!range.shadowedSeqs.every((seq) => surfaceNow.has(seq))) {
      try { await unlink(backupPath) } catch { /* ignore */ }
      continue
    }
    try {
      const pruneEvent = session.append('compaction/prune', {
        shadowedRange: { start: range.startSeq, end: range.endSeq },
        shadowedSeqs: range.shadowedSeqs,
        shadowedTokenCount: shadowedTokens,
      })
      session.append('user/message', userMessage, {
        surfaceOp: { op: 'replace', startSeq: range.startSeq, endSeq: range.endSeq },
        sourceEventSeqs: [pruneEvent.seq, ...range.shadowedSeqs],
      })
    } catch (error) {
      try { await unlink(backupPath) } catch { /* ignore */ }
      try { options.logger?.warn?.(`frugal auto stage fold stopped: ${String(error?.message || error)}`) } catch { /* ignore */ }
      break
    }
    folded += 1
    savedTokens += saved
    if (estimators && typeof estimators.observeFold === 'function') {
      estimators.observeFold(cardTokens, shadowedTokens)
    }
    void logDecision({
      sessionId: session.id,
      layer: 'l3',
      action: 'auto-fold',
      startSeq: range.startSeq,
      endSeq: range.endSeq,
      savedTokens: saved,
    })
    autoFoldState.set(key, now)
    if (typeof options.recordStageFold === 'function') {
      try {
        options.recordStageFold({
          sessionId: session.id,
          originalChars: range.chars,
          finalChars: card.length,
          auto: true,
          savedTokens: saved,
        })
      } catch { /* ignore */ }
    }
  }
  if (folded > 0) {
    try { await sessions.flush(session) } catch { /* best-effort */ }
  }
  return { folded, savedTokens, totalTokens, mode: options.mode || 'idle' }
  } finally {
    clearInterval(heartbeat)
    await lock.release()
  }
}

export function createStageFoldTool(ctx, config, recordStageFold) {
  return {
    name: 'frugal_fold',
    description: 'L3 阶段折叠（模型按需）：action=list 列出当前会话可折叠的旧工具轮区间（带 group id，可包含已有摘要卡，便于合并）；action=fold 提交 startSeq/endSeq（或 start_id/end_id）与 summary，把该区间整体替换为一张摘要卡；也可用 changes 一次提交 1–8 项，summary 传 null 表示删除旧摘要，correction:true 在已有摘要末尾追加更正，override:true 原位改写已有摘要。摘要必须保留关键结论、证据与未完成项；旧原文备份在 frugal-cuts，可用 frugal_context 按 seq 回读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'fold'], description: '操作' },
        startSeq: { type: 'integer', description: 'fold 的起始旧事件序号（list 返回）' },
        endSeq: { type: 'integer', description: 'fold 的结束旧事件序号（list 返回）' },
        start_id: { type: 'string', description: 'fold 的起始 group id（list 返回，如 r000001）' },
        end_id: { type: 'string', description: 'fold 的结束 group id（可选，默认与 start_id 相同）' },
        summary: { type: ['string', 'null'], description: 'fold 的摘要文本，保留关键结论、证据与未完成项；传 null 表示删除旧摘要' },
        changes: {
          type: 'array',
          description: '一次提交 1–8 个折叠/删除项；每项含 startSeq、endSeq、summary（summary 为 null 表示删除）',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              startSeq: { type: 'integer' },
              endSeq: { type: 'integer' },
              start_id: { type: 'string' },
              end_id: { type: 'string' },
              summary: { type: ['string', 'null'] },
              correction: { type: 'boolean' },
              override: { type: 'boolean' },
            },
            required: ['summary'],
          },
        },
      },
      required: ['action'],
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: { message: { type: 'string' } },
        required: ['message'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '') }],
    },
    async execute(args, exec) {
      const result = await runStageFold(ctx, exec?.agent, config, args, { recordStageFold })
      return { message: result.message }
    },
  }
}
