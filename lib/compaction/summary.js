/**
 * 官方 compaction 的确定性摘要器。
 *
 * 当待压缩输入以工具轮为主时，用确定性的抽取式摘要替代官方 LLM 摘要：
 * 保留用户请求、助手结论、工具调用/结果摘要与错误线索，不调用模型。
 * 非工具型输入（纯对话）返回 null，由官方 BasicCompactionEngine.summarize 兜底。
 */
import { detectOutputType, foldStructured } from '../structured.js'

function messageText(message) {
  const content = message?.content ?? message?.message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((block) => {
    if (!block) return ''
    if (block.type === 'text' && typeof block.text === 'string') return block.text
    if (block.type === 'tool-call') {
      const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
      return `[tool-call] ${block.name || ''} ${args}`
    }
    if (block.type === 'tool-result') {
      const inner = typeof block.content === 'string' ? block.content : JSON.stringify(block.content ?? '')
      return `[tool-result] ${inner}`
    }
    return ''
  }).filter(Boolean).join('\n')
}

export function messageTextForCompaction(message) {
  return messageText(message)
}

export function estimateCompactionTokens(input) {
  const messages = Array.isArray(input?.messages) ? input.messages : []
  return messages.reduce((sum, message) => sum + Math.ceil(messageText(message).length / 3), 0)
}

/**
 * 官方摘要前的 pre-slim：输入估算超过 maxTokens 时，保留首尾消息，
 * 把中间消息裁剪到预算内，避免上游超窗。
 */
export function preSlimCompactionInput(input, maxTokens = 120000) {
  const messages = Array.isArray(input?.messages) ? input.messages : []
  if (messages.length === 0) return input
  const total = estimateCompactionTokens(input)
  if (total <= maxTokens) return input
  const head = messages.slice(0, 2)
  const tail = messages.slice(-4)
  const middle = messages.slice(2, -4)
  const headTokens = head.reduce((sum, message) => sum + Math.ceil(messageText(message).length / 3), 0)
  const tailTokens = tail.reduce((sum, message) => sum + Math.ceil(messageText(message).length / 3), 0)
  const budget = Math.max(1000, maxTokens - headTokens - tailTokens)
  const perMiddle = middle.length > 0 ? Math.max(100, Math.floor(budget / middle.length)) : 0
  const slimMiddle = middle.map((message) => {
    const text = messageText(message)
    const clipped = text.length > perMiddle * 3 ? text.slice(0, Math.max(0, perMiddle * 3 - 1)) + '…' : text
    return { ...message, content: [{ type: 'text', text: clipped }] }
  })
  return { ...input, messages: [...head, ...slimMiddle, ...tail] }
}

function clip(text, max) {
  if (text.length <= max) return text
  return text.slice(0, Math.max(0, max)) + '…'
}

/**
 * 返回 { summary, provider, model, rawOutput } 或 null（不适合确定性摘要）。
 */
export function buildDeterministicCompactionSummary(input, options = {}) {
  const messages = Array.isArray(input?.messages) ? input.messages : []
  if (messages.length === 0) return null
  const maxChars = Math.max(400, Number(options.maxChars) || 4000)
  const userLines = []
  const assistantLines = []
  const toolLines = []
  let toolCalls = 0
  let toolResults = 0
  let errors = 0
  for (const message of messages) {
    const role = message?.role ?? message?.message?.role ?? ''
    const content = message?.content ?? message?.message?.content
    const text = messageText(message)
    if (!text) continue
    if (role === 'user') {
      userLines.push(text)
    } else if (role === 'assistant') {
      const calls = Array.isArray(content) ? content.filter((block) => block?.type === 'tool-call') : []
      toolCalls += calls.length
      const plain = text.replace(/\[tool-call\][^\n]*/g, '').trim()
      if (plain) assistantLines.push(plain)
    } else if (role === 'tool') {
      toolResults += 1
      if (/error\b|exception\b|failed|traceback|panic:|fatal/i.test(text)) errors += 1
      toolLines.push(text)
    }
  }
  if (toolCalls === 0 && toolResults === 0 && options.force !== true) return null
  const header = `[dsh-frugal 确定性压缩摘要] 共 ${messages.length} 条消息，${toolCalls} 次工具调用，${toolResults} 个工具结果，${errors} 个疑似错误。`
  const budget = maxChars - header.length
  if (budget < 200) return null
  const userBudget = Math.floor(budget * 0.25)
  const assistantBudget = Math.floor(budget * 0.25)
  const toolBudget = budget - userBudget - assistantBudget
  const sections = []
  if (userLines.length > 0) sections.push('## 用户请求\n' + clip(userLines.join('\n---\n'), userBudget))
  if (assistantLines.length > 0) sections.push('## 助手结论\n' + clip(assistantLines.join('\n---\n'), assistantBudget))
  if (toolLines.length > 0) {
    const shown = toolLines.slice(0, 8)
    const perTool = Math.max(120, Math.floor(toolBudget / shown.length))
    const summaries = shown.map((text, index) => {
      const type = detectOutputType({ toolName: '', text })
      const folded = type
        ? foldStructured(text, { type, maxChars: perTool, headLines: 8, tailLines: 4, maxErrorLines: 6, marker: () => '' })
        : null
      return `### 工具结果 ${index + 1}\n${folded?.text || clip(text, perTool)}`
    })
    sections.push('## 工具结果摘要\n' + clip(summaries.join('\n'), toolBudget))
  }
  const text = header + '\n\n' + sections.join('\n\n')
  if (text.length > maxChars) return null
  return {
    summary: [{ type: 'text', text }],
    provider: 'frugal',
    model: 'frugal-extract',
    rawOutput: [{ type: 'text', text }],
  }
}
