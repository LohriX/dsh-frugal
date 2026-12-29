/**
 * 小切计划 worker：在后台线程里计算 keepCount（最近轮次、keepRoundTokens、
 * 最近数值工具组保护），避免主线程在长会话上做重复的数值表识别。
 * 只接收序列化后的轮次摘要，不接触会话对象或文件。
 */
import { parentPort } from 'node:worker_threads'
import { extractNumericTable } from './tables.js'

export function planKeepCount(payload = {}) {
  const rounds = Array.isArray(payload.rounds) ? payload.rounds : []
  const localCut = payload.localCut || {}
  const totalTokens = Number(payload.totalTokens) || 0
  const keep = Math.max(0, Number(localCut.keepRounds) || 0)
  let keepCount = keep
  if (localCut.keepRoundTokens > 0) {
    let retained = 0
    for (let index = rounds.length - 1; index >= 0; index -= 1) {
      retained += Number(rounds[index]?.tokens) || 0
      keepCount = Math.max(keepCount, rounds.length - index)
      if (retained >= localCut.keepRoundTokens) break
    }
  }
  if (localCut.protectNumericGroups !== false) {
    const numericBudget = Math.min(
      Math.floor(totalTokens / 8),
      Math.max(1000, Number(localCut.numericKeepMaxTokens) || 24000),
    )
    let numericRetained = 0
    for (let index = rounds.length - 1; index >= 0; index -= 1) {
      const text = rounds[index]?.text || ''
      if (!text || !extractNumericTable(text)) continue
      const tokens = Number(rounds[index]?.tokens) || 0
      if (numericRetained + tokens > numericBudget) break
      numericRetained += tokens
      keepCount = Math.max(keepCount, rounds.length - index)
    }
  }
  return { keepCount, eligibleCount: Math.max(0, rounds.length - keepCount) }
}

if (parentPort) {
  parentPort.on('message', (message) => {
    const { id, payload } = message || {}
    try {
      parentPort.postMessage({ id, ok: true, result: planKeepCount(payload) })
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: String(error?.message || error) })
    }
  })
}
