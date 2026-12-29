/**
 * L1 入站归档：在工具结果进入上下文之前，把超长输出归档到磁盘，
 * 只把一段短预览（结构化摘要或头尾摘录）+ 落盘指针送回模型。
 *
 * 与 live-compact 的 ingress offload 对齐：
 * - 普通工具输出按动态经济学阈值归档（冷启动约 880 token，随上下文与回读历史变化）；
 * - read 输出超过 readMaxChars（默认 36000 字符，约 12K token）也归档，
 *   即使 read 在 folding.exemptTools 中；
 * - 超过 largeChars（默认 200000 字符）的输出总是归档；
 * - 预览上限 previewChars（默认 2000 字符），远小于 folding.maxToolChars。
 *
 * 不调用模型；归档失败时返回 null，调用方保留原文。
 */
import { detectOutputType, foldStructured } from './structured.js'
import { computeIngressThreshold, resolveEconomicsConfig } from './economics.js'
import { tablePreview, revisionPlan, priceNotice } from './tables.js'
import { classifyReadTarget } from './read-targets.js'
import { clampInt, toList, sliceStart, sliceEnd, parseJsonArgs } from './util.js'
import { readFile, writeFile } from 'node:fs/promises'
import { sha256Hex } from './shadow.js'

export const DEFAULT_INGRESS = {
  enabled: true,
  dynamic: true,
  previewChars: 2000,
  minChars: 12000,
  readMaxChars: 36000,
  largeChars: 200000,
  errorEnabled: true,
  errorMinTokens: 8000,
  economics: resolveEconomicsConfig({}),
  exemptTools: [
    'edit',
    'write',
    'todo_write',
    'update_goal',
    'ask_user_question',
    'subagent_run',
    'job_kill',
    'job_list',
    'frugal_context',
    'frugal_fold',
    'project_context',
    'live_compact_context',
  ],
}

export function resolveIngressConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: input.enabled !== false,
    dynamic: input.dynamic !== false,
    previewChars: clampInt(input.previewChars, 400, 20000, DEFAULT_INGRESS.previewChars),
    minChars: clampInt(input.minChars, 1000, 1000000, DEFAULT_INGRESS.minChars),
    readMaxChars: clampInt(input.readMaxChars, 1000, 2000000, DEFAULT_INGRESS.readMaxChars),
    largeChars: clampInt(input.largeChars, 10000, 5000000, DEFAULT_INGRESS.largeChars),
    errorEnabled: input.errorEnabled !== false,
    errorMinTokens: clampInt(input.errorMinTokens, 1000, 200000, DEFAULT_INGRESS.errorMinTokens),
    economics: resolveEconomicsConfig(input.economics),
    exemptTools: toList(input.exemptTools, DEFAULT_INGRESS.exemptTools),
  }
}

/**
 * 构造入站归档预览。纯函数，不读写文件。
 * 返回 { text, strategy, savedChars } 或 null（没有足够收益/预算不足）。
 */
export function buildIngressPreview(fullText, options = {}) {
  if (typeof fullText !== 'string' || fullText.length === 0) return null
  const previewChars = Math.max(400, Number(options.previewChars) || DEFAULT_INGRESS.previewChars)
  const spillPath = typeof options.spillPath === 'string' ? options.spillPath : ''
  const note = spillPath
    ? `\n\n[... dsh-frugal 已折叠（入站归档）：原文 ${fullText.length} 字符已归档；需要细节时用 read 按行读取：${spillPath} ...]`
    : `\n\n[... dsh-frugal 已折叠（入站归档）：原文 ${fullText.length} 字符；落盘失败，需要细节请缩短输出后重跑 ...]`
  const budget = previewChars - note.length
  if (budget < 200) return null
  // 数值表修订差量优先：与上次数值表同构时只输出变化的行/单元格。
  if (options.structured !== false && typeof options.previousText === 'string') {
    const plan = revisionPlan(options.previousText, fullText, { maxChars: budget })
    if (plan && plan.text.length <= budget) {
      const savedTokens = Math.max(0, Math.ceil((fullText.length - (plan.text.length + note.length)) / 3))
      const price = priceNotice({
        savedTokens,
        costTokens: 0,
        rates: options.rates,
        cacheWriteMultiplier: options.cacheWriteMultiplier,
      })
      const withPrice = plan.text + (plan.text.length + note.length + price.length + 2 <= budget ? `\n${price}` : '') + note
      if (withPrice.length < fullText.length) {
        return { text: withPrice, strategy: 'numeric-table-delta', savedChars: fullText.length - withPrice.length }
      }
    }
  }
  // 数值表优先：JSON 数组 / NDJSON / CSV 的数值行比头尾摘录更可核验。
  if (options.structured !== false) {
    const table = tablePreview(fullText, { maxChars: budget })
    if (table && table.text.length <= budget) {
      const text = table.text + note
      if (text.length < fullText.length) {
        return { text, strategy: table.strategy, savedChars: fullText.length - text.length }
      }
    }
  }
  const type = options.type || detectOutputType({ toolName: options.toolName || '', text: fullText, args: options.args })
  if (options.structured !== false && type) {
    const candidate = foldStructured(fullText, {
      type,
      maxChars: budget,
      headLines: 30,
      tailLines: 20,
      maxErrorLines: 12,
      marker: () => '',
    })
    if (candidate && candidate.text.length <= budget) {
      const text = candidate.text + note
      if (text.length < fullText.length) {
        return { text, strategy: candidate.strategy || type, savedChars: fullText.length - text.length }
      }
    }
  }
  const headBudget = Math.floor(budget * 0.6)
  const tailBudget = Math.max(0, budget - headBudget - 20)
  const head = sliceStart(fullText, headBudget)
  const tail = tailBudget >= 24 ? sliceEnd(fullText, tailBudget) : ''
  const text = head + (tail ? '\n…（中间省略）…\n' + tail : '') + note
  if (text.length >= fullText.length) return null
  return { text, strategy: 'head-tail', savedChars: fullText.length - text.length }
}

/**
 * 判断一个工具结果是否应该走 L1 入站归档。
 * 返回 { threshold, reason } 或 null。
 */
export function ingressDecision(ingress, toolName, originalLen, options = {}) {
  if (!ingress || !ingress.enabled) return null
  if (ingress.exemptTools.includes(toolName)) return null
  if (options.readingSpill) return null
  const isRead = options.isRead === true || toolName === 'read'
  const economics = ingress.economics || resolveEconomicsConfig({})
  let dynamicTokens = 0
  if (ingress.dynamic && !isRead) {
    dynamicTokens = computeIngressThreshold({
      rates: economics.rates,
      cacheWriteMultiplier: economics.cacheWriteMultiplier,
      latestTokens: options.economics?.latestTokens || 0,
      carrySteps: options.economics?.carrySteps ?? economics.carrySteps,
      previewTokens: economics.previewTokens,
      qOffload: options.economics?.qOffload ?? economics.qOffload,
      readHardCapTokens: economics.bashHardCapTokens ?? economics.readHardCapTokens,
    })
  }
  if (options.isError) {
    if (ingress.errorEnabled === false) return null
    const errorFloor = Math.max(1000, Number(ingress.errorMinTokens) || DEFAULT_INGRESS.errorMinTokens)
    const threshold = Math.max(errorFloor, dynamicTokens) * 3
    if (originalLen > ingress.largeChars) return { threshold, reason: 'large' }
    if (originalLen > threshold) return { threshold, reason: 'error' }
    return null
  }
  let threshold = isRead ? ingress.readMaxChars : ingress.minChars
  if (ingress.dynamic && !isRead) {
    // 动态模式不再叠加 minChars 的 4K token 下限：阈值完全由经济学估算决定。
    threshold = dynamicTokens * 3
  }
  if (originalLen > ingress.largeChars) return { threshold, reason: 'large' }
  if (originalLen > threshold) return { threshold, reason: isRead ? 'read' : 'size' }
  return null
}

const READ_LIKE_TOOL = /^(read|read_file|readfile|get_file|getfile|view_file|viewfile|list_dir|listdir|list_files|listfiles|search_files|searchfiles|grep|glob|ops_inspect_local_file|ops_grep)$/i

/**
 * 判断一次工具调用是否属于“读取正文”：
 * - 工具名 read；
 * - 工具元数据声明 liveCompact.ingress === 'read' 或 toolOperation 为只读 content；
 * - PTC/run_code 的子调用全部是读取类工具。
 */
export function classifyToolOperation(exec, result) {
  const name = String(exec?.name || '')
  const meta = result?.presentationMeta
  if (meta?.liveCompact?.ingress === 'read') return { kind: 'read', isRead: true }
  const op = meta?.toolOperation
  if (op && op.operation === 'read' && op.mutates === false && op.resultKind === 'content') {
    return { kind: 'read', isRead: true }
  }
  if (name === 'read') return { kind: 'read', isRead: true }
  // 只读 shell 命令（cat/head/tail/sed -n/grep/rg/awk/jq/Get-Content 等）按读取类处理。
  const target = classifyReadTarget(name, parseJsonArgs(exec?.arguments))
  if (target?.isRead) return { kind: 'read', isRead: true, paths: target.paths }
  if (name === 'run_code' || name === 'ptc' || name === 'runCode') {
    const args = parseJsonArgs(exec?.arguments)
    const calls = Array.isArray(args?.calls) ? args.calls : Array.isArray(args?.toolCalls) ? args.toolCalls : []
    if (calls.length > 0 && calls.every((call) => READ_LIKE_TOOL.test(String(call?.name || call?.tool || '')))) {
      return { kind: 'read', isRead: true, ptc: true }
    }
  }
  return { kind: 'default', isRead: false }
}

/** 写入 spill 的预览绑定 sidecar：记录全文哈希与预览哈希，供回读校验。 */
export async function writePreviewBinding(spillPath, meta = {}) {
  if (!spillPath) return false
  try {
    await writeFile(`${spillPath}.meta.json`, JSON.stringify({
      ...meta,
      updatedAt: new Date().toISOString(),
    }), 'utf8')
    return true
  } catch {
    return false
  }
}

export async function readPreviewBinding(spillPath) {
  if (!spillPath) return null
  try {
    const data = JSON.parse(await readFile(`${spillPath}.meta.json`, 'utf8'))
    return data && typeof data === 'object' ? data : null
  } catch {
    return null
  }
}

export { sha256Hex }
