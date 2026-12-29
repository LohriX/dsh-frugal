import { createHash } from 'node:crypto'
import { clampInt, toList } from './util.js'

/**
 * dsh-frugal 循环保护（硬上限）
 *
 * 在 tools/post-execute 观察每次工具调用；命中以下任一条件即判定为疑似循环：
 *   1. 连续 N 次工具结果在忽略时间戳/数字/UUID/空白后几乎相同；
 *   2. 同一工具连续调用超过 M 次（read/grep/glob 等批量只读工具，以及 pwsh/终端等
 *      通用执行工具豁免；通用工具连续调用通常是不同命令，真正的重复由条件 1 兜底）。
 * 命中后本轮工具结果被替换为错误提示，并在下一次 agent/pre-step 直接拒绝该步，
 * 强制结束本轮，不依赖模型自觉。新的用户消息会重置该 agent 的计数。
 */

export const DEFAULT_LOOP_GUARD = {
  enabled: true,
  maxIdenticalResults: 6,
  maxConsecutiveSameTool: 30,
  minResultChars: 40,
  exemptTools: [
    'read', 'grep', 'glob', 'web_search', 'web_fetch',
    'apply_patch', 'edit', 'write',
    'ask_user_question', 'wait_agent', 'job_output', 'list_agents', 'send_message',
    // 通用执行/终端工具：连续调用通常是不同的命令或脚本，不是循环；
    // 真正的重复仍由「连续相同结果」条件兜底。
    'pwsh', 'bash', 'shell', 'cua_run_code',
    'terminal_open', 'terminal_send', 'terminal_read', 'terminal_list', 'terminal_close', 'terminal_signal',
    // DSH 内置的 ops_* 工具族与只读/记忆/时间线工具：连续调用通常是不同的命令或查询。
    'ops_bash', 'ops_inspect_local_file', 'ops_grep', 'ops_glob', 'ops_discover_tools', 'ops_status', 'read_image',
    'frugal_context', 'frugal_fold', 'project_context', 'memo',
    'timeline_read', 'timeline_pull', 'timeline_tasks', 'timeline_tree', 'timeline_reply',
  ],
  transparentTools: ['todo_write', 'update_goal'],
}

const RESULT_EXEMPT = new Set(['ask_user_question', 'wait_agent', 'job_output'])

export function resolveLoopGuardConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: input.enabled !== false,
    maxIdenticalResults: clampInt(input.maxIdenticalResults, 2, 100, DEFAULT_LOOP_GUARD.maxIdenticalResults),
    maxConsecutiveSameTool: clampInt(input.maxConsecutiveSameTool, 2, 200, DEFAULT_LOOP_GUARD.maxConsecutiveSameTool),
    minResultChars: clampInt(input.minResultChars, 0, 10000, DEFAULT_LOOP_GUARD.minResultChars),
    exemptTools: toList(input.exemptTools, DEFAULT_LOOP_GUARD.exemptTools),
    transparentTools: toList(input.transparentTools, DEFAULT_LOOP_GUARD.transparentTools),
  }
}

/** 归一化工具结果：时间戳、UUID、数字和空白不参与“相同结果”判断。 */
export function normalizeLoopText(text) {
  return String(text || '')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim()
}

function resultText(result) {
  const content = Array.isArray(result?.content) ? result.content : []
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

export function createLoopGuard(config) {
  const states = new Map()
  const exempt = new Set(config.exemptTools)
  const transparent = new Set(config.transparentTools)

  const observe = (exec, result) => {
    if (!config.enabled) return null
    if (!exec?.agent || exec.parent !== undefined) return null
    const agentId = exec.agent.id
    const tool = exec.name
    let entry = states.get(agentId)
    if (!entry) {
      entry = { lastTool: '', sameTool: 0, lastHash: '', sameResult: 0, tripped: false, reason: '' }
      states.set(agentId, entry)
    }
    if (entry.tripped) return entry

    const isTransparent = transparent.has(tool)
    const isExempt = exempt.has(tool)

    if (!isTransparent) {
      if (isExempt) {
        entry.lastTool = ''
        entry.sameTool = 0
      } else {
        if (entry.lastTool === tool) entry.sameTool += 1
        else {
          entry.lastTool = tool
          entry.sameTool = 1
        }
        if (entry.sameTool >= config.maxConsecutiveSameTool) {
          entry.tripped = true
          entry.reason = `同一工具「${tool}」连续调用 ${entry.sameTool} 次`
          return entry
        }
      }
    }

    if (!isTransparent && !RESULT_EXEMPT.has(tool)) {
      const normalized = normalizeLoopText(resultText(result))
      if (normalized.length >= config.minResultChars) {
        const hash = createHash('sha256').update(normalized).digest('hex')
        if (entry.lastHash === hash) entry.sameResult += 1
        else {
          entry.lastHash = hash
          entry.sameResult = 1
        }
        if (entry.sameResult >= config.maxIdenticalResults) {
          entry.tripped = true
          entry.reason = `连续 ${entry.sameResult} 次工具结果几乎相同（忽略时间戳/数字）`
          return entry
        }
      } else {
        entry.lastHash = ''
        entry.sameResult = 0
      }
    }
    return null
  }

  const reset = (agentId) => {
    if (agentId) states.delete(agentId)
  }

  /**
   * 在 agent/pre-step 调用：新的用户消息重置计数；已触发循环保护则拒绝下一步。
   */
  const shouldReject = (agentId, messages) => {
    if (!config.enabled || !agentId) return false
    const hasUser = Array.isArray(messages) && messages.some((message) => message && message.role === 'user' && message.source?.kind === 'user')
    if (hasUser) {
      states.delete(agentId)
      return false
    }
    const entry = states.get(agentId)
    if (entry?.tripped) {
      states.delete(agentId)
      return true
    }
    return false
  }

  return { observe, reset, shouldReject }
}
