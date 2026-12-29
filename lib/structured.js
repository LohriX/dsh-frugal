/**
 * dsh-frugal 结构化折叠模块（纯 Node 内置模块、确定性、无模型/网络/文件系统调用）。
 *
 * 对外导出：
 *   detectOutputType({ toolName, text, args }) -> 'git-diff' | 'test-report' | 'json' | 'csv' | 'html' | 'source' | 'terminal-log' | null
 *   foldStructured(text, options) -> { text, removed, strategy, detail, originalChars, finalChars } | null
 *
 * 所有折叠策略只返回“结构摘要 + 关键证据”，不负责落盘；marker 由调用方提供以插入落盘路径等说明。
 */

const STRATEGY_TYPES = new Set(['git-diff', 'test-report', 'json', 'csv', 'html', 'source', 'terminal-log'])
const DEFAULT_MAX_CHARS = 4000
const MARKER_RESERVE = 220
const MAX_JSON_DEPTH = 7
const HTML_MAX_DEPTH = 6
const HTML_MAX_REPEAT = 4
const HTML_MAX_OUTLINE_LINES = 110

// ---------------------------------------------------------------------------
// 通用小工具
// ---------------------------------------------------------------------------

function clipText(value, max) {
  const s = value == null ? '' : String(value)
  if (!Number.isFinite(max) || max <= 0) return ''
  if (s.length <= max) return s
  if (max === 1) return '…'
  let cut = s.slice(0, max - 1)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return `${cut}…`
}

function lineCost(lines) {
  let total = 0
  for (const line of lines) total += line.length + 1
  return total
}

/**
 * 在一段预算内尽量多地保留 lines；省略时追加 noteFn(omitted)。note 本身也计入预算。
 */
function fitLinesWithNote(lines, budget, noteFn) {
  const chosen = []
  let used = 0
  for (const line of lines) {
    const cost = line.length + 1
    if (used + cost > budget) break
    chosen.push(line)
    used += cost
  }
  let omitted = lines.length - chosen.length
  let note = ''
  if (omitted > 0) {
    note = typeof noteFn === 'function' ? noteFn(omitted) : ''
    while (chosen.length > 0 && used + note.length + 1 > budget) {
      used -= chosen.pop().length + 1
      omitted += 1
      note = typeof noteFn === 'function' ? noteFn(omitted) : ''
    }
    if (used + note.length + 1 > budget) {
      note = ''
    } else {
      used += note.length + 1
    }
  }
  return { chosen, note, omitted, used }
}

function oneLine(value) {
  return String(value == null ? '' : value).replace(/\r\n?/g, '↵').replace(/\n/g, '↵').replace(/\t/g, ' ')
}

function stripAnsi(value) {
  return String(value == null ? '' : value)
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
}

function safeInt(value, fallback, min = 0) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.floor(n))
}

// ---------------------------------------------------------------------------
// 输出类型检测
// ---------------------------------------------------------------------------

const SOURCE_EXT_RE = /\.(?:js|jsx|ts|tsx|mjs|cjs|py|go|rs|java|c|cc|cpp|h|cs|php|rb|vue|svelte)\b/i
const TEST_HINT_RE = /(?:^|[^a-z0-9])(?:tests?|testing|unittest|vitest|jest|pytest|mocha|jasmine|ava|tap)(?=[^a-z0-9]|$)/i
const TEST_REPORT_PATTERNS = [
  /^Test Suites:/m,
  /^Tests:/m,
  /^Test Files\b/m,
  /^Test Files\s{2,}\S/m,
  /\btest result:\s*(?:ok|FAILED)\b/,
  /^TAP version \d+/im,
  /^not ok \d+\b/m,
  /^=+ test session starts =+$/m,
  /\bpytest-\d/m,
  /^@?pytest\b[^\n]{0,80}(?:passed|failed|error|collected|session)/im,
  /^=+ FAILURES =+$/m,
  /^=+ short test summary info =+$/m,
  /^Ran \d+ tests? in \d/m,
  /^--- FAIL:\s*\S+/m,
  /^FAILED \S+::\S+/m,
  /^(?:FAIL|PASS)\s+\S+\.(?:test|spec)\.[cm]?[jt]sx?\b/m,
  /^# (?:tests|pass|fail) \d+$/m,
  /^\s*●\s+\S/m,
  /^FAIL\s+\S+\s+>\s+\S/m,
]

const LOG_LINE_RE = /^(?:\s*\[?\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}(?::\d{2})?|\s*\[\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\]|\s*(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|CRITICAL|FATAL)\b[:\s[]|\s*at\s+[\w.$<>]+\s*\(|[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\b)/

function parseArgsInfo(args) {
  const info = { command: '', pathText: '', raw: '', commandLike: '' }
  if (args == null) return info
  let obj = args
  if (typeof args === 'string') {
    const s = args.trim()
    if (!s) return info
    try {
      const parsed = JSON.parse(s)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) obj = parsed
      else {
        info.raw = s
        info.commandLike = s
        return info
      }
    } catch {
      info.raw = s
      info.commandLike = s
      return info
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const pick = (names) => {
      for (const name of names) {
        const value = obj[name]
        if (typeof value === 'string' && value.trim()) return value.trim()
      }
      return ''
    }
    info.command = pick(['command', 'cmd', 'script', 'shell'])
    info.pathText = pick(['path', 'file_path', 'filePath', 'filepath', 'file', 'filename', 'target_file', 'targetFile', 'Path', 'FilePath'])
  }
  const rawParts = []
  if (info.command) rawParts.push(info.command)
  if (info.pathText) rawParts.push(info.pathText)
  info.raw = rawParts.join(' ')
  info.commandLike = info.command || (typeof args === 'string' ? info.raw : '')
  return info
}

function countChar(text, ch) {
  let count = 0
  for (let i = 0; i < text.length; i += 1) if (text[i] === ch) count += 1
  return count
}

function looksLikeTerminalLog(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim())
  if (lines.length === 0) return false
  let hits = 0
  for (const line of lines) if (LOG_LINE_RE.test(line)) hits += 1
  if (/^\s*(?:Traceback \(most recent call last\)|Exception in thread\b|panic:)/m.test(text)) return true
  if (/^\s*at\s+\S+\s+\([^)]*:\d+:\d+\)/m.test(text) && hits >= 1) return true
  if (hits >= 2 && hits / lines.length >= 0.35) return true
  return hits >= 1 && hits / lines.length >= 0.5
}

function detectSourceByContent(text) {
  const codeLine = /^\s*(?:import\b|export\b|from\s+[\w.]+\s+import\b|#\s*include\b|(?:pub\s+)?(?:async\s+)?(?:function|class|interface|struct|trait|impl|enum|namespace|module)\b|def\s+\w+\s*\(|fn\s+\w+\s*\(|func\s+(?:\([^)]*\)\s*)?\w+\s*\(|package\s+[\w.]+|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=|require\s*\()/m
  if (!codeLine.test(text)) return false
  // 至少两处代码特征，或带块/箭头/类型声明的强特征；纯日志不算源码。
  const featureCount = (text.match(/(?:^|\n)\s*(?:import\b|export\b|from\s+[\w.]+\s+import\b|#\s*include\b|def\s+\w+\s*\(|fn\s+\w+\s*\(|func\s+\w+\s*\(|(?:pub\s+)?(?:async\s+)?(?:function|class|interface|struct|trait|impl|enum)\b|package\s+[\w.]+|(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=)/g) || []).length
  if (featureCount >= 2) return true
  const strong = /=>\s*\{|\)\s*\{\s*$|^\s*export\s+default\b|^\s*export\s+(?:const|function|class|default)\b/m.test(text)
  const codePunct = (text.match(/[{}();=]/g) || []).length
  return strong && codePunct >= 4
}

function detectHtml(text, trimmed) {
  if (/^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b)/i.test(trimmed)) return true
  const tags = trimmed.match(/<\/?[a-zA-Z][a-zA-Z0-9:-]*(?:\s[^<>]*?)?\/?>/g) || []
  if (tags.length < 3) return false
  let tagChars = 0
  for (const tag of tags) tagChars += tag.length
  const density = tagChars / Math.max(1, trimmed.length)
  const knownStart = /^<(?:div|p|span|main|section|article|header|footer|nav|form|table|ul|ol|li|h[1-6]|title|meta|link|script|style|template|dialog|aside|figure|a|button|input|label|select|textarea)\b/i.test(trimmed)
  const closing = /<\/[a-zA-Z][^>]*>/.test(trimmed)
  if (knownStart && tags.length >= 3 && closing && (density >= 0.25 || (density >= 0.12 && tags.length >= 5))) return true
  return tags.length >= 4 && density >= 0.2 && (knownStart || tags.length >= 8) && closing
}

function detectCsvDelimiter(text) {
  const trimmed = String(text).trim()
  if (!trimmed) return null
  // 以 { / [ 开头且带 JSON 风格键的坏 JSON / 花括号日志，不按 CSV 处理
  if (/^[\[{][^\n]*"\s*:/.test(trimmed) || /^[\[{]\s*["{[\d-]/.test(trimmed)) return null
  const lines = trimmed.split(/\r?\n/)
  if (lines.length < 2) return null
  let best = null
  for (const delim of ['\t', ',', ';', '|']) {
    const firstLine = lines[0]
    if (!firstLine.includes(delim)) continue
    const records = parseCsvRecords(trimmed, delim)
    if (records.length < 2) continue
    const header = records[0].fields
    if (header.length < 2) continue
    const counts = records.map((record) => record.fields.length)
    const freq = new Map()
    for (const count of counts) freq.set(count, (freq.get(count) || 0) + 1)
    let modal = 0
    let modalCount = 0
    for (const [count, n] of freq) {
      if (n > modalCount || (n === modalCount && count > modal)) {
        modal = count
        modalCount = n
      }
    }
    if (modal < 2) continue
    const stable = modalCount / records.length
    if (stable < 0.6) continue
    if (delim === ',' || delim === ';') {
      if (looksLikeProseOrLog(lines, records, delim)) continue
    }
    const firstCount = countChar(firstLine, delim)
    const score = { delim, stable, modal, firstCount }
    if (
      !best ||
      score.stable > best.stable + 1e-9 ||
      (Math.abs(score.stable - best.stable) < 1e-9 &&
        (score.modal > best.modal || (score.modal === best.modal && score.firstCount > best.firstCount)))
    ) {
      best = score
    }
  }
  return best ? best.delim : null
}

function looksLikeProseOrLog(lines, records, delim) {
  // 日志行：时间戳/级别/堆栈
  let logLike = 0
  for (const line of lines) {
    if (
      /^\s*\[?\d{4}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}/.test(line) ||
      /^\s*\[?\d{1,2}:\d{2}:\d{2}[.,\d]*\]?\s/.test(line) ||
      /^\s*(?:TRACE|DEBUG|INFO|NOTICE|WARN(?:ING)?|ERROR|CRITICAL|FATAL)\b/.test(line) ||
      /^\s*\[\s*(?:info|warn|warning|error|debug|trace)\s*\]/i.test(line)
    ) {
      logLike += 1
    }
  }
  if (logLike >= Math.max(1, Math.ceil(lines.length * 0.5))) return true

  const first = lines[0] || ''
  const spacedRatio = delim === ',' ? countChar(first, ',') : countChar(first, ';')
  let spaced = 0
  for (let i = 0; i < first.length; i += 1) {
    if (first[i] === delim && /\s/.test(first[i + 1] || '')) spaced += 1
  }
  const spaceAfterRatio = spacedRatio > 0 ? spaced / spacedRatio : 0

  let sentenceEnd = 0
  let allMultiword = 0
  for (const record of records) {
    const raw = String(record.raw || '').trim()
    if (/[.!?。！？]$/.test(raw)) sentenceEnd += 1
    const nonEmpty = record.fields.map((f) => f.trim()).filter(Boolean)
    if (nonEmpty.length >= 2 && nonEmpty.every((f) => /\S\s+\S/.test(f))) allMultiword += 1
  }
  const sentenceRatio = sentenceEnd / records.length
  const multiRatio = allMultiword / records.length
  if (multiRatio >= 0.3 && (spaceAfterRatio >= 0.5 || sentenceRatio >= 0.5)) return true
  if (/[.!?。！？]$/.test(first.trim()) && sentenceRatio >= 0.5) return true
  return false
}

/**
 * 检测工具输出类型。
 * @param {{ toolName?: string, text?: string, args?: unknown }} [input]
 */
export function detectOutputType({ toolName = '', text = '', args } = {}) {
  try {
    const src = typeof text === 'string' ? text : String(text ?? '')
    const tool = String(toolName ?? '').toLowerCase()
    const info = parseArgsInfo(args)
    const command = info.command.toLowerCase()
    const argRaw = `${info.raw} ${typeof args === 'string' ? args : ''}`.toLowerCase()
    const trimmed = src.trim()
    if (!trimmed) return null

    // 1) git diff
    const hasDiffGit = /^diff --git /m.test(src)
    const hasUnified = /^---\s+\S/m.test(src) && /^\+\+\+\s+\S/m.test(src) && /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m.test(src)
    const hasHunk = /^@@\s+-\d+(?:,\d+)?\s+\+\d+(?:,\d+)?\s+@@/m.test(src)
    const diffHint = /(?:^|[^a-z])(?:git[-_\s]?diff|diff)(?:[^a-z]|$)/.test(`${tool} ${command}`)
    if (hasDiffGit || hasUnified || (hasHunk && diffHint && /^[+-][^+-]/m.test(src))) return 'git-diff'

    // 2) test report
    if (TEST_HINT_RE.test(tool) || TEST_HINT_RE.test(info.command) || TEST_REPORT_PATTERNS.some((re) => re.test(src))) {
      return 'test-report'
    }

    // 3) JSON（必须以 { 或 [ 开头且能完整解析，避免误判带花括号的日志）
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        JSON.parse(trimmed)
        return 'json'
      } catch {
        // 继续走其它检测
      }
    }

    // 4) HTML
    if (detectHtml(src, trimmed)) return 'html'

    // 5) CSV
    if (detectCsvDelimiter(src)) return 'csv'

    // 6) source
    if (SOURCE_EXT_RE.test(info.pathText || argRaw) && !looksLikeTerminalLog(src)) return 'source'
    if (!looksLikeTerminalLog(src) && detectSourceByContent(src)) return 'source'

    // 7) terminal-log
    if (looksLikeTerminalLog(src)) return 'terminal-log'
    return null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// 主入口：foldStructured
// ---------------------------------------------------------------------------

function normalizeFoldOptions(options) {
  const opts = options && typeof options === 'object' ? options : {}
  const rawMax = Number(opts.maxChars)
  const maxChars = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : DEFAULT_MAX_CHARS
  return {
    opts,
    maxChars,
    headLines: safeInt(opts.headLines, 40, 0),
    tailLines: safeInt(opts.tailLines, 16, 0),
    maxErrorLines: Math.max(1, safeInt(opts.maxErrorLines, 30, 1)),
    marker: typeof opts.marker === 'function' ? opts.marker : null,
  }
}

/**
 * 结构化折叠入口。类型不适用、解析失败或无法变短时返回 null（调用方回退行级折叠）。
 */
export function foldStructured(text, options = {}) {
  try {
    if (typeof text !== 'string' || text.length === 0) return null
    const config = normalizeFoldOptions(options)
    const { opts, maxChars, maxErrorLines, marker } = config
    let type = opts.type
    if (type === undefined) {
      type = detectOutputType({ text, ...opts })
    }
    if (type === null) return null
    if (!STRATEGY_TYPES.has(type)) return null
    if (text.length <= maxChars) return null

    const reserve = marker ? Math.min(MARKER_RESERVE, Math.floor(maxChars * 0.3)) : 0
    const bodyBudget = Math.max(24, maxChars - reserve)
    let result = null
    switch (type) {
      case 'json':
        result = foldJson(text, bodyBudget)
        break
      case 'csv':
        result = foldCsv(text, bodyBudget, maxErrorLines)
        break
      case 'git-diff':
        result = foldGitDiff(text, bodyBudget)
        break
      case 'test-report':
        result = foldTestReport(text, bodyBudget, maxErrorLines, config)
        break
      case 'html':
        result = foldHtml(text, bodyBudget)
        break
      case 'source':
        result = foldSource(text, bodyBudget, maxErrorLines)
        break
      case 'terminal-log':
        result = foldTerminalLog(text, bodyBudget, config)
        break
      default:
        result = null
    }
    if (!result || typeof result.body !== 'string' || !result.body) return null
    let body = result.body
    if (body.length > bodyBudget) body = clipText(body, bodyBudget)
    if (!body || body.length >= text.length) return null

    const detail = clipText(result.detail || `${type} 结构摘要`, 180)
    let markerText = ''
    if (marker) {
      const estimatedRemoved = Math.max(0, text.length - body.length)
      const produced = marker({ removed: estimatedRemoved, strategy: type, detail })
      markerText = produced == null ? '' : String(produced)
    }
    const finalText = body + markerText
    if (finalText.length >= text.length) return null
    const originalChars = text.length
    const finalChars = finalText.length
    const removed = Math.max(0, originalChars - finalChars)
    if (removed <= 0) return null
    return {
      text: finalText,
      removed,
      strategy: type,
      detail,
      originalChars,
      finalChars,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// JSON：按字段结构折叠
// ---------------------------------------------------------------------------

function sampleIndices(len, cap = 80) {
  if (len <= cap) {
    const all = []
    for (let i = 0; i < len; i += 1) all.push(i)
    return all
  }
  const picked = new Set()
  const edge = Math.floor(cap / 4)
  for (let i = 0; i < edge; i += 1) picked.add(i)
  for (let i = len - edge; i < len; i += 1) picked.add(i)
  const mid = cap - picked.size
  for (let i = 0; i < mid; i += 1) picked.add(Math.floor(((i + 0.5) * len) / mid))
  return [...picked].sort((a, b) => a - b)
}

function probeIndices(len, cap = 4) {
  if (len <= cap) {
    const all = []
    for (let i = 0; i < len; i += 1) all.push(i)
    return all
  }
  return [0, 1, len - 1]
}

function jsonTypeLabel(desc) {
  if (!desc) return 'any'
  switch (desc.kind) {
    case 'primitive':
      return desc.type
    case 'object':
      return 'object'
    case 'array': {
      if (!desc.elem) return 'array'
      const inner = jsonTypeLabel(desc.elem)
      return inner.includes('|') ? `(${inner})[]` : `${inner}[]`
    }
    case 'union':
      return desc.of.map(jsonTypeLabel).filter((label, idx, arr) => arr.indexOf(label) === idx).join('|')
    case 'opaque':
      return '…'
    default:
      return 'any'
  }
}

function describeJson(value, depth = 0) {
  if (value === null) return { kind: 'primitive', type: 'null' }
  const t = typeof value
  if (t === 'string' || t === 'number' || t === 'boolean') return { kind: 'primitive', type: t }
  if (depth >= MAX_JSON_DEPTH) return { kind: 'opaque' }
  if (Array.isArray(value)) {
    if (value.length === 0) return { kind: 'array', length: 0, elem: null }
    let elem = null
    for (const idx of sampleIndices(value.length, 64)) {
      const next = describeJson(value[idx], depth + 1)
      elem = elem ? mergeJsonDesc(elem, next) : next
    }
    return { kind: 'array', length: value.length, elem }
  }
  if (t === 'object') {
    const fields = new Map()
    for (const key of Object.keys(value)) fields.set(key, describeJson(value[key], depth + 1))
    return { kind: 'object', fields, size: fields.size }
  }
  return { kind: 'opaque' }
}

function mergeJsonDesc(a, b) {
  if (!a) return b
  if (!b) return a
  if (a.kind === 'primitive' && b.kind === 'primitive' && a.type === b.type) return a
  if (a.kind === 'object' && b.kind === 'object') {
    const fields = new Map(a.fields)
    for (const [key, val] of b.fields) {
      fields.set(key, fields.has(key) ? mergeJsonDesc(fields.get(key), val) : val)
    }
    return { kind: 'object', fields, size: fields.size }
  }
  if (a.kind === 'array' && b.kind === 'array') {
    return {
      kind: 'array',
      length: a.length === b.length ? a.length : null,
      elem: a.elem && b.elem ? mergeJsonDesc(a.elem, b.elem) : a.elem || b.elem || null,
    }
  }
  const of = []
  for (const desc of [a, b]) {
    if (desc.kind === 'union') of.push(...desc.of)
    else of.push(desc)
  }
  const unique = new Map()
  for (const desc of of) {
    const label = jsonTypeLabel(desc)
    if (!unique.has(label)) unique.set(label, desc)
  }
  const list = [...unique.values()]
  if (list.length === 1) return list[0]
  return { kind: 'union', of: list }
}

function jsonTopLabel(root, value) {
  if (root.kind === 'object') return `object（${root.size} 个字段）`
  if (root.kind === 'array') {
    const elem = root.elem ? jsonTypeLabel(root.elem) : 'any'
    return `array（长度 ${value.length}，元素 ${elem}）`
  }
  return jsonTypeLabel(root)
}

function jsonStructureLines(root) {
  const lines = []
  const arraySummary = (path, desc) => {
    const len = desc.length === null ? '不一' : desc.length
    if (!desc.elem) return `${path}: array（长度 ${len}）`
    if (desc.elem.kind === 'object') return `${path}: object[]（长度 ${len}，元素 ${desc.elem.size} 个字段）`
    return `${path}: ${jsonTypeLabel(desc)}（长度 ${len}）`
  }
  const emitField = (path, desc, indent) => {
    if (desc.kind === 'object') {
      lines.push(`${indent}${path}: object（${desc.size} 个字段）`)
      for (const [key, child] of desc.fields) emitField(`${path}.${key}`, child, `${indent}  `)
    } else if (desc.kind === 'array') {
      lines.push(`${indent}${arraySummary(path, desc)}`)
      if (desc.elem) emitArrayElem(desc.elem, `${path}[]`, `${indent}  `)
    } else {
      lines.push(`${indent}${path}: ${jsonTypeLabel(desc)}`)
    }
  }
  const emitArrayElem = (elem, path, indent) => {
    if (elem.kind === 'object') {
      for (const [key, child] of elem.fields) emitField(`${path}.${key}`, child, indent)
    } else if (elem.kind === 'array') {
      lines.push(`${indent}${arraySummary(path, elem)}`)
      if (elem.elem) emitArrayElem(elem.elem, `${path}[]`, `${indent}  `)
    } else if (elem.kind === 'union') {
      const obj = elem.of.find((desc) => desc.kind === 'object')
      if (obj) for (const [key, child] of obj.fields) emitField(`${path}.${key}`, child, indent)
    }
  }
  if (root.kind === 'object') {
    for (const [key, desc] of root.fields) emitField(key, desc, '  ')
  } else if (root.kind === 'array') {
    lines.push(`  ${arraySummary('$', root)}`)
    if (root.elem) emitArrayElem(root.elem, '$[]', '    ')
  } else {
    lines.push(`  $: ${jsonTypeLabel(root)}`)
  }
  return lines
}

function collectJsonArrays(value, path, out, seenPaths, depth = 0) {
  if (depth > MAX_JSON_DEPTH + 1) return
  if (Array.isArray(value)) {
    if (!seenPaths.has(path)) {
      seenPaths.add(path)
      out.push({ path, length: value.length, value })
    }
    if (value.length > 0 && depth < 6) {
      for (const idx of probeIndices(value.length, 3)) {
        collectJsonArrays(value[idx], `${path}[]`, out, seenPaths, depth + 1)
      }
    }
  } else if (value && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      collectJsonArrays(value[key], path === '$' ? key : `${path}.${key}`, out, seenPaths, depth + 1)
    }
  }
}

function pruneJsonSample(value, depth, maxStr, maxKeys = 12) {
  if (value === null) return null
  const t = typeof value
  if (t === 'string') return value.length > maxStr ? `${value.slice(0, maxStr)}…` : value
  if (t === 'number' || t === 'boolean') return value
  if (Array.isArray(value)) {
    if (depth <= 0) return value.length ? `[…${value.length} 项]` : []
    const total = value.length
    const kept = []
    if (total <= 3) {
      for (const item of value) kept.push(pruneJsonSample(item, depth - 1, maxStr, maxKeys))
      return kept
    }
    kept.push(pruneJsonSample(value[0], depth - 1, maxStr, maxKeys))
    kept.push(pruneJsonSample(value[1], depth - 1, maxStr, maxKeys))
    kept.push(`…(+${total - 3})`)
    kept.push(pruneJsonSample(value[total - 1], depth - 1, maxStr, maxKeys))
    return kept
  }
  if (t === 'object') {
    const keys = Object.keys(value)
    if (depth <= 0) return `{…${keys.length} 个字段}`
    const result = {}
    for (const key of keys.slice(0, maxKeys)) result[key] = pruneJsonSample(value[key], depth - 1, maxStr, maxKeys)
    if (keys.length > maxKeys) result['…'] = `另有 ${keys.length - maxKeys} 个字段`
    return result
  }
  return String(value)
}

function renderJsonSample(value, sampleCap, maxStr) {
  let text
  try {
    text = JSON.stringify(pruneJsonSample(value, 3, maxStr))
  } catch {
    text = String(value)
  }
  if (text === undefined) text = String(value)
  return clipText(text, sampleCap)
}

function renderJsonSamples(arrays, sampleCap, maxStr, budget) {
  const title = '数组样例:'
  let remaining = budget - title.length - 1
  if (remaining <= 0) return { lines: [], shown: 0, omitted: arrays.length, omittedSamples: 0 }
  const models = arrays.map((entry) => {
    const len = entry.length
    const indices = len <= 4 ? [...Array(len).keys()] : [0, 1, len - 2, len - 1]
    const samples = indices.map((idx) => ({
      idx,
      text: `    [${idx}] ${renderJsonSample(entry.value[idx], sampleCap, maxStr)}`,
      required: idx === 0 || idx === len - 1,
    }))
    return { ...entry, samples, header: `  ${entry.path}（长度 ${len}）:`, kept: new Set(), included: false }
  })
  let shown = 0
  for (const model of models) {
    const required = model.samples.filter((sample) => sample.required)
    const headerCost = model.header.length + 1
    const requiredCost = required.reduce((sum, sample) => sum + sample.text.length + 1, 0)
    if (remaining >= headerCost + requiredCost) {
      model.included = true
      for (const sample of required) model.kept.add(sample.idx)
      remaining -= headerCost + requiredCost
      shown += 1
    } else if (remaining >= headerCost + required[0].text.length + 1) {
      model.included = true
      model.kept.add(required[0].idx)
      remaining -= headerCost + required[0].text.length + 1
      shown += 1
    }
  }
  // 第二遍：首尾之外的额外样例
  for (const model of models) {
    if (!model.included) continue
    for (const sample of model.samples) {
      if (model.kept.has(sample.idx)) continue
      const cost = sample.text.length + 1
      if (cost <= remaining) {
        model.kept.add(sample.idx)
        remaining -= cost
      }
    }
  }
  const lines = [title]
  let totalKept = 0
  let totalSamples = 0
  for (const model of models) {
    if (!model.included) continue
    lines.push(model.header)
    const kept = model.samples.filter((sample) => model.kept.has(sample.idx)).sort((a, b) => a.idx - b.idx)
    for (const sample of kept) lines.push(sample.text)
    totalKept += kept.length
    totalSamples += model.samples.length
  }
  const omittedSamples = models.reduce((sum, model) => sum + model.samples.length, 0) - totalKept
  if (omittedSamples > 0) {
    const note = `  … 另有 ${omittedSamples} 条数组样例因预算省略`
    if (remaining >= note.length + 1) {
      lines.push(note)
      remaining -= note.length + 1
    } else if (lines.length > 1) {
      lines[lines.length - 1] = clipText(lines[lines.length - 1], Math.max(1, remaining - 1))
    }
  }
  return { lines, shown, omitted: arrays.length - shown, omittedSamples }
}

function foldJson(rawText, budget) {
  let value
  try {
    value = JSON.parse(rawText.trim())
  } catch {
    return null
  }
  let root
  try {
    root = describeJson(value, 0)
  } catch {
    return null
  }
  const arraysAll = []
  try {
    collectJsonArrays(value, '$', arraysAll, new Set(), 0)
  } catch {
    // 极端情况下只保留结构
  }
  const nonEmpty = arraysAll.filter((entry) => entry.length > 0)
  const header = ['# JSON 结构摘要', `顶层: ${jsonTopLabel(root, value)}`]
  const structureTitle = '结构:'
  const structureAll = jsonStructureLines(root)
  const sampleCap = Math.min(240, Math.max(80, Math.floor(budget * 0.18)))
  const maxStr = Math.min(80, Math.max(32, Math.floor(sampleCap * 0.4)))
  const fixedCost = lineCost(header) + structureTitle.length + 1
  let remaining = Math.max(0, budget - fixedCost)
  const sampleEstimate = nonEmpty.reduce(
    (sum, entry) => sum + 70 + Math.min(entry.length <= 4 ? entry.length : 4, 4) * (sampleCap + 16),
    0,
  )
  const sampleReserve = nonEmpty.length > 0 ? Math.min(Math.floor(remaining * 0.45), sampleEstimate) : 0
  const structureBudget = Math.max(0, remaining - sampleReserve)
  const structFit = fitLinesWithNote(structureAll, structureBudget, (n) => `  … 其余 ${n} 项结构因预算省略`)
  const lines = [...header, structureTitle, ...structFit.chosen]
  if (structFit.note) lines.push(structFit.note)
  let sampleInfo = { lines: [], shown: 0, omitted: nonEmpty.length, omittedSamples: 0 }
  if (nonEmpty.length > 0) {
    const usedNow = lineCost(lines)
    sampleInfo = renderJsonSamples(nonEmpty, sampleCap, maxStr, Math.max(0, budget - usedNow))
    if (sampleInfo.lines.length > 0) lines.push(...sampleInfo.lines)
  }
  const body = lines.join('\n')
  const detail = `JSON 结构摘要：顶层 ${root.kind}，数组 ${arraysAll.length} 个（样例 ${sampleInfo.shown} 个），结构 ${structureAll.length - structFit.omitted}/${structureAll.length} 项`
  return { body, detail }
}

// ---------------------------------------------------------------------------
// CSV：表头/统计/异常行
// ---------------------------------------------------------------------------

const CSV_KEYWORD_RE = /\b(?:errors?|fail(?:ed|ure|s)?|fatal|warn(?:ing)?s?|exception|panic|critical)\b|错误|失败|异常|警告|告警|出错/i
const CSV_NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function parseCsvRecords(input, delim) {
  const text = String(input)
  const n = text.length
  const records = []
  let fields = []
  let field = ''
  let inQuotes = false
  let line = 1
  let recordStartLine = 1
  let rawStart = 0
  let i = 0
  const finishField = () => {
    fields.push(field)
    field = ''
  }
  const finishRecord = (endIdx, endLine) => {
    const raw = text.slice(rawStart, endIdx)
    const blank = fields.length === 1 && fields[0] === '' && raw.trim() === ''
    if (!blank) records.push({ fields, startLine: recordStartLine, endLine, raw })
    fields = []
    field = ''
  }
  while (i < n) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      if (ch === '\r') {
        if (text[i + 1] === '\n') i += 2
        else i += 1
        field += '\n'
        line += 1
        continue
      }
      if (ch === '\n') {
        field += '\n'
        line += 1
        i += 1
        continue
      }
      field += ch
      i += 1
      continue
    }
    if (ch === '"' && field === '') {
      inQuotes = true
      i += 1
      continue
    }
    if (ch === delim) {
      finishField()
      i += 1
      continue
    }
    if (ch === '\r' || ch === '\n') {
      let nl = 1
      if (ch === '\r' && text[i + 1] === '\n') nl = 2
      finishField()
      finishRecord(i, line)
      i += nl
      line += 1
      recordStartLine = line
      rawStart = i
      continue
    }
    field += ch
    i += 1
  }
  if (rawStart < n || field !== '' || fields.length > 0) {
    finishField()
    finishRecord(n, line)
  }
  if (records.length > 0 && records[0].fields.length > 0) {
    records[0].fields[0] = records[0].fields[0].replace(/^\uFEFF/, '')
  }
  return records
}

function delimiterLabel(delim) {
  if (delim === '\t') return '制表符 Tab (\\t)'
  if (delim === ',') return '逗号 (,)'
  if (delim === ';') return '分号 (;)'
  if (delim === '|') return '竖线 (|)'
  return JSON.stringify(delim)
}

function parseNumericValue(text) {
  const t = String(text).trim()
  if (!CSV_NUMERIC_RE.test(t)) return null
  const n = Number(t)
  return Number.isFinite(n) ? n : null
}

function formatCsvNumber(value) {
  if (!Number.isFinite(value)) return String(value)
  const rounded = Math.round(value * 1e6) / 1e6
  return String(rounded)
}

function quantileSorted(sorted, p) {
  if (sorted.length === 0) return NaN
  const pos = (sorted.length - 1) * p
  const base = Math.floor(pos)
  const rest = pos - base
  const low = sorted[base]
  const high = sorted[Math.min(base + 1, sorted.length - 1)]
  return low + (high - low) * rest
}

function foldCsv(rawText, budget, maxErrorLines) {
  const text = String(rawText).replace(/^\uFEFF/, '')
  const delim = detectCsvDelimiter(text)
  if (!delim) return null
  let records
  try {
    records = parseCsvRecords(text, delim)
  } catch {
    return null
  }
  if (records.length < 2) return null
  const header = records[0].fields
  if (header.length < 2) return null
  const data = records.slice(1)
  if (data.length === 0) return null

  const reasonsByRec = new Map()
  const addReason = (rec, reason) => {
    if (!reasonsByRec.has(rec)) reasonsByRec.set(rec, [])
    const list = reasonsByRec.get(rec)
    if (!list.includes(reason)) list.push(reason)
  }
  const wellFormed = []
  for (const rec of data) {
    if (rec.fields.length !== header.length) {
      addReason(rec, `列数不匹配(期望 ${header.length} 实得 ${rec.fields.length})`)
    } else {
      wellFormed.push(rec)
    }
  }

  const statsLines = []
  const outlierByRec = new Map()
  for (let ci = 0; ci < header.length; ci += 1) {
    let emptyCount = 0
    const distinct = new Set()
    const numeric = []
    for (const rec of wellFormed) {
      const rawVal = rec.fields[ci] == null ? '' : rec.fields[ci]
      const trimmedVal = rawVal.trim()
      if (trimmedVal === '') {
        emptyCount += 1
        continue
      }
      distinct.add(trimmedVal)
      const num = parseNumericValue(trimmedVal)
      if (num !== null) numeric.push({ value: num, rec, raw: trimmedVal })
    }
    const nonEmpty = wellFormed.length - emptyCount
    const colNameRaw = oneLine(header[ci] == null ? '' : header[ci]).trim()
    const colName = clipText(colNameRaw || `列${ci + 1}`, 28)
    const isNumericCol = nonEmpty > 0 && numeric.length > 0 && numeric.length >= Math.ceil(nonEmpty * 0.6)
    if (isNumericCol) {
      const sorted = numeric.map((item) => item.value).sort((a, b) => a - b)
      const min = sorted[0]
      const max = sorted[sorted.length - 1]
      let sum = 0
      for (const v of sorted) sum += v
      const mean = sum / sorted.length
      const q1 = quantileSorted(sorted, 0.25)
      const q3 = quantileSorted(sorted, 0.75)
      const iqr = q3 - q1
      const lowFence = q1 - 1.5 * iqr
      const highFence = q3 + 1.5 * iqr
      let outliers = 0
      for (const item of numeric) {
        if (item.value < lowFence || item.value > highFence) {
          outliers += 1
          if (!outlierByRec.has(item.rec)) outlierByRec.set(item.rec, [])
          outlierByRec.get(item.rec).push(`数值离群(${colName}=${clipText(item.raw, 24)})`)
        }
      }
      statsLines.push(
        `  [${ci + 1}] ${colName}: 类型=number, 空值=${emptyCount}, 去重=${distinct.size}, min=${formatCsvNumber(min)}, max=${formatCsvNumber(max)}, 均值=${formatCsvNumber(mean)}, 离群=${outliers}`,
      )
    } else {
      statsLines.push(`  [${ci + 1}] ${colName}: 类型=text, 空值=${emptyCount}, 去重=${distinct.size}`)
    }
  }
  for (const [rec, reasons] of outlierByRec) for (const reason of reasons) addReason(rec, reason)
  for (const rec of data) {
    const haystack = rec.fields.join(' | ')
    const match = CSV_KEYWORD_RE.exec(haystack)
    if (match) addReason(rec, `关键词(${match[0]})`)
  }

  const abnormal = data.filter((rec) => reasonsByRec.has(rec))
  const previewCap = Math.min(130, Math.max(48, Math.floor(budget / 8)))
  const shownAbnormal = abnormal.slice(0, maxErrorLines)
  const capOmitted = abnormal.length - shownAbnormal.length
  const abnormalLines = shownAbnormal.map((rec) => {
    const lineTag = rec.endLine > rec.startLine ? `L${rec.startLine}-L${rec.endLine}` : `L${rec.startLine}`
    const previewRaw = rec.fields.length > 0 ? rec.fields.map((f) => oneLine(f).trim()).join(' | ') : oneLine(rec.raw).trim()
    const preview = clipText(previewRaw.replace(/\s+/g, ' ').trim(), previewCap)
    return `  ${lineTag} [${reasonsByRec.get(rec).join('; ')}] ${preview}`
  })

  const headerRawDisplay = header.map((h) => clipText(oneLine(h).trim() || '(空列名)', 28)).join(' | ')
  const headerCap = Math.max(80, Math.min(1600, Math.floor(budget * 0.55)))
  const headerTruncated = headerRawDisplay.length > headerCap
  const preamble = [
    '# CSV 结构摘要',
    `分隔符: ${delimiterLabel(delim)}`,
    `维度: ${data.length} 行 × ${header.length} 列（不含表头；含表头共 ${records.length} 行）`,
    `表头(${header.length}列): ${clipText(headerRawDisplay, headerCap)}${headerTruncated ? ' …(已截断)' : ''}`,
  ]
  const statsTitle = `列统计（基于 ${wellFormed.length} 行规整数据，共 ${header.length} 列）:`
  const lines = [...preamble]
  const remaining = budget - lineCost(preamble)

  if (abnormal.length === 0) {
    const emptyAnomaly = '异常行: 未发现异常行'
    const statsBudget = Math.max(0, remaining - emptyAnomaly.length - 2)
    lines.push(emptyAnomaly)
    lines.push(statsTitle)
    const statsFit = fitLinesWithNote(statsLines, Math.max(0, statsBudget - statsTitle.length - 1), (n) => `  … 另有 ${n} 列统计因预算省略`)
    lines.push(...statsFit.chosen)
    if (statsFit.note) lines.push(statsFit.note)
  } else {
    const anomalyTitle = `异常行（共 ${abnormal.length} 条${capOmitted > 0 ? `，maxErrorLines 限制列出前 ${shownAbnormal.length} 条` : ''}）:`
    const anomalyAllCost = lineCost([anomalyTitle, ...abnormalLines])
    let anomalyBudgetTotal
    if (anomalyAllCost + lineCost([statsTitle]) + 90 <= remaining) {
      anomalyBudgetTotal = anomalyAllCost
    } else {
      anomalyBudgetTotal = Math.max(anomalyTitle.length + 1, Math.floor(remaining * 0.55))
    }
    lines.push(anomalyTitle)
    const anomalyTextBudget = Math.max(0, anomalyBudgetTotal - anomalyTitle.length - 1)
    const anomalyFit = fitLinesWithNote(abnormalLines, anomalyTextBudget, (n) => `  … 另有 ${n + capOmitted} 条异常行未显示（受 maxErrorLines/预算限制）`)
    lines.push(...anomalyFit.chosen)
    if (anomalyFit.note) lines.push(anomalyFit.note)
    else if (capOmitted > 0) {
      const note = `  … 另有 ${capOmitted} 条异常行未显示（受 maxErrorLines 限制）`
      if (lineCost(lines) + note.length + 1 <= budget) lines.push(note)
    }
    const statsBudget = budget - lineCost(lines) - statsTitle.length - 1
    if (statsBudget > 40) {
      const statsFit = fitLinesWithNote(statsLines, statsBudget, (n) => `  … 另有 ${n} 列统计因预算省略`)
      lines.push(statsTitle, ...statsFit.chosen)
      if (statsFit.note) lines.push(statsFit.note)
    } else {
      const shortNote = `列统计: 因预算省略 ${header.length} 列统计`
      if (lineCost(lines) + shortNote.length + 1 <= budget) lines.push(shortNote)
    }
  }
  // 末尾兜底：若极紧预算下仍超，仅保留能容纳的行
  while (lineCost(lines) > budget && lines.length > preamble.length) lines.pop()
  if (lineCost(lines) > budget) {
    return { body: clipText(preamble.join('\n'), budget), detail: `CSV：${data.length} 行 × ${header.length} 列，异常 ${abnormal.length} 条（预算过紧，仅保留表头摘要）` }
  }
  const body = lines.join('\n')
  const detail = `CSV：${data.length} 行 × ${header.length} 列；异常 ${abnormal.length} 条；列统计 ${countStatsShown(lines, statsLines)}/${header.length} 列`
  return { body, detail }
}

function countStatsShown(lines, statsLines) {
  const set = new Set(statsLines)
  let count = 0
  for (const line of lines) if (set.has(line)) count += 1
  return count
}

// ---------------------------------------------------------------------------
// git diff：按文件/重要性分配预算，保留路径、增删统计与差异正文
// ---------------------------------------------------------------------------

const GENERATED_BASENAMES_RE = /^(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|cargo\.lock|poetry\.lock|composer\.lock|gemfile\.lock|go\.sum|flake\.lock|pubspec\.lock|podfile\.lock|packages\.lock\.json)$/i
const GENERATED_EXT_RE = /\.(?:lockb?|snap|map|gz|tgz|zip|tar|7z|rar|png|jpe?g|gif|webp|ico|bmp|pdf|woff2?|ttf|eot|otf|mp[34]|wav|ogg|webm|wasm|class|jar|exe|dll|so|dylib|pyc|pyo|o|a|obj|min\.js|min\.css|bundle\.js|bundle\.css|chunk\.js|chunk\.css|pb\.go|pb\.ts|_pb2\.py)$/i

function isGeneratedPath(path) {
  const p = String(path || '').replace(/\\/g, '/').toLowerCase()
  if (!p) return false
  const base = p.split('/').pop() || p
  if (GENERATED_BASENAMES_RE.test(base)) return true
  if (GENERATED_EXT_RE.test(base)) return true
  if (/\.(?:generated|gen|g)\.(?:[cm]?[jt]sx?|py|go|rs|java|cs|php|rb)$/.test(base)) return true
  if (
    /(?:^|\/)(?:__snapshots__|snapshots?|dist|build|out|coverage|vendor|node_modules|generated|gen|__generated__|target|\.next|\.nuxt|bower_components)(?:\/|$)/.test(p)
  ) {
    return true
  }
  return false
}

function unquoteGitPath(raw) {
  let s = String(raw || '').trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const body = s.slice(1, -1)
    s = body
      .replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)))
      .replace(/\\(["\\tnr])/g, (_, c) => ({ '"': '"', '\\': '\\', t: '\t', n: '\n', r: '\r' }[c] || c))
  }
  return s
}

function cleanDiffPath(raw, prefix) {
  let s = String(raw || '').trim()
  if (!s) return ''
  if (s.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")/.exec(s)
    s = unquoteGitPath(m ? m[1] : s)
  } else {
    s = s.replace(/\t.*$/, '').replace(/\s+\d{4}-\d{2}-\d{2}.*$/, '')
    if (prefix && s.startsWith(prefix)) s = s.slice(prefix.length)
  }
  if (s === '/dev/null') return s
  if (s.startsWith('a/') || s.startsWith('b/')) s = s.slice(2)
  return s.trim()
}

function pathFromDiffGitLine(line) {
  const rest = line.slice('diff --git '.length).trim()
  if (rest.startsWith('"')) {
    const tokens = []
    let i = 0
    while (i < rest.length && tokens.length < 2) {
      while (rest[i] === ' ') i += 1
      if (rest[i] === '"') {
        let j = i + 1
        while (j < rest.length) {
          if (rest[j] === '\\') j += 2
          else if (rest[j] === '"') break
          else j += 1
        }
        tokens.push(unquoteGitPath(rest.slice(i, j + 1)))
        i = j + 1
      } else {
        let j = i
        while (j < rest.length && rest[j] !== ' ') j += 1
        tokens.push(rest.slice(i, j))
        i = j
      }
    }
    return { oldPath: cleanDiffPath(tokens[0] || '', 'a/'), newPath: cleanDiffPath(tokens[1] || tokens[0] || '', 'b/') }
  }
  let a = ''
  let b = ''
  const idx = rest.indexOf(' b/')
  if (rest.startsWith('a/') && idx > 0) {
    a = rest.slice(0, idx)
    b = rest.slice(idx + 1)
  } else {
    const parts = rest.split(' ')
    if (parts.length >= 2) {
      a = parts[0]
      b = parts.slice(1).join(' ')
    } else {
      a = rest
      b = rest
    }
  }
  return { oldPath: cleanDiffPath(a, 'a/'), newPath: cleanDiffPath(b, 'b/') }
}

function parseHunkHeader(line) {
  const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line)
  if (!m) return null
  return {
    oldStart: Number(m[1]),
    oldRemain: m[2] === undefined ? 1 : Number(m[2]),
    newStart: Number(m[3]),
    newRemain: m[4] === undefined ? 1 : Number(m[4]),
  }
}

function parseDiffFileBody(sectionLines, file) {
  let hunk = null
  let remainOld = 0
  let remainNew = 0
  for (const line of sectionLines) {
    if (/^@@ /.test(line)) {
      const parsed = parseHunkHeader(line)
      if (!parsed) continue
      hunk = { header: line, lines: [] }
      file.hunks.push(hunk)
      remainOld = parsed.oldRemain
      remainNew = parsed.newRemain
      continue
    }
    if (hunk && (remainOld > 0 || remainNew > 0)) {
      const c = line[0]
      if (c === '+') {
        hunk.lines.push(line)
        file.additions += 1
        remainNew = Math.max(0, remainNew - 1)
        continue
      }
      if (c === '-') {
        hunk.lines.push(line)
        file.deletions += 1
        remainOld = Math.max(0, remainOld - 1)
        continue
      }
      if (c === ' ') {
        hunk.lines.push(line)
        remainOld -= 1
        remainNew -= 1
        continue
      }
      if (c === '\\') {
        hunk.lines.push(line)
        continue
      }
      if (line === '') {
        hunk.lines.push(' ')
        remainOld -= 1
        remainNew -= 1
        continue
      }
      remainOld = 0
      remainNew = 0
      hunk = null
    }
    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      file.binary = true
      continue
    }
    if (line.startsWith('--- ')) {
      const p = cleanDiffPath(line.slice(4), 'a/')
      if (p === '/dev/null' || line.includes('/dev/null')) file.hasOldNull = true
      else if (p) file.oldPath = p
      continue
    }
    if (line.startsWith('+++ ')) {
      const p = cleanDiffPath(line.slice(4), 'b/')
      if (p === '/dev/null' || line.includes('/dev/null')) file.hasNewNull = true
      else if (p) file.newPath = p
      continue
    }
    if (line.startsWith('rename from ')) {
      file.renameFrom = cleanDiffPath(line.slice(12), '')
      continue
    }
    if (line.startsWith('rename to ')) {
      file.renameTo = cleanDiffPath(line.slice(10), '')
      continue
    }
    if (line.startsWith('deleted file mode ')) file.deletedMode = true
    else if (line.startsWith('new file mode ')) file.newMode = true
    if (/Code generated .*DO NOT EDIT|@generated|AUTO-GENERATED/i.test(line)) file.generatedHint = true
  }
}

function finalizeDiffFile(file) {
  if (file.renameFrom) file.oldPath = file.renameFrom
  if (file.renameTo) {
    file.newPath = file.renameTo
    file.path = file.renameTo
  } else if (file.hasNewNull) {
    file.path = file.oldPath || file.newPath || file.path
  } else if (file.newPath) {
    file.path = file.newPath
  }
  if (!file.path) file.path = file.newPath || file.oldPath || '(unified diff)'
}

function splitPlainUnified(lines) {
  const sections = []
  let cur = null
  let oldRemain = 0
  let newRemain = 0
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (oldRemain > 0 || newRemain > 0) {
      if (/^@@ /.test(line)) {
        const parsed = parseHunkHeader(line)
        if (cur) cur.push(line)
        if (parsed) {
          oldRemain = parsed.oldRemain
          newRemain = parsed.newRemain
        }
        i += 1
        continue
      }
      const c = line[0]
      if (c === '+') newRemain = Math.max(0, newRemain - 1)
      else if (c === '-') oldRemain = Math.max(0, oldRemain - 1)
      else if (c === ' ' || line === '') {
        oldRemain = Math.max(0, oldRemain - 1)
        newRemain = Math.max(0, newRemain - 1)
      }
      if (cur) cur.push(line)
      i += 1
      continue
    }
    if (/^@@ /.test(line)) {
      const parsed = parseHunkHeader(line)
      if (!cur) {
        cur = []
        sections.push(cur)
      }
      cur.push(line)
      if (parsed) {
        oldRemain = parsed.oldRemain
        newRemain = parsed.newRemain
      }
      i += 1
      continue
    }
    if (line.startsWith('--- ') && i + 1 < lines.length && lines[i + 1].startsWith('+++ ')) {
      cur = [line, lines[i + 1]]
      sections.push(cur)
      oldRemain = 0
      newRemain = 0
      i += 2
      continue
    }
    if (cur) cur.push(line)
    i += 1
  }
  return sections
}

function diffFileHeader(file, status) {
  const old = file.oldPath && file.oldPath !== file.path && !file.hasOldNull ? ` (原 ${file.oldPath})` : ''
  return `## ${file.path}${old} (+${file.additions}/-${file.deletions}) [${status}]`
}

function fullDiffLines(file) {
  const out = [diffFileHeader(file, '完整')]
  if (file.hunks.length === 0) {
    if (file.binary) out.push('  （二进制文件差异，未展开）')
    else out.push('  （无文本 hunk：仅模式/重命名/空文件等元数据变更）')
    return out
  }
  for (const hunk of file.hunks) {
    out.push(hunk.header)
    for (const line of hunk.lines) out.push(line)
  }
  return out
}

function compactDiffLines(file) {
  const out = [diffFileHeader(file, '裁剪:省略上下文')]
  for (const hunk of file.hunks) {
    out.push(hunk.header)
    for (const line of hunk.lines) {
      if (line.startsWith('+') || line.startsWith('-') || line.startsWith('\\')) out.push(line)
    }
  }
  out.push('  … 已裁剪：省略未变更上下文行')
  return out
}

function changedCountOf(file) {
  let count = 0
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) if (line.startsWith('+') || line.startsWith('-')) count += 1
  }
  return count
}

function truncatedDiffLines(file, budget) {
  const totalChanged = changedCountOf(file)
  const header = diffFileHeader(file, '裁剪:变更行截断')
  if (totalChanged === 0) {
    return { lines: fullDiffLines(file), keptChanged: 0, totalChanged: 0, complete: true }
  }
  if (header.length + 1 >= budget) {
    return { lines: [clipText(header, Math.max(1, budget - 1))], keptChanged: 0, totalChanged, complete: false }
  }
  const hunkHeaders = file.hunks.map((hunk) => clipText(hunk.header, 160))
  const headersCost = lineCost(hunkHeaders)
  const noteWorst = `  … 已裁剪：保留 ${totalChanged}/${totalChanged} 行变更（其余变更行因预算省略）`
  const changeClip = Math.min(200, Math.max(60, Math.floor(budget / 3)))
  const changedByHunk = file.hunks.map(() => [])
  let firstChanged = ''
  for (let hi = 0; hi < file.hunks.length; hi += 1) {
    for (const line of file.hunks[hi].lines) {
      if (line.startsWith('+') || line.startsWith('-')) {
        const display = clipText(line, changeClip)
        changedByHunk[hi].push(display)
        if (!firstChanged) firstChanged = display
      }
    }
  }
  const remaining = budget - (header.length + 1)
  const normal = remaining >= headersCost + noteWorst.length + 1 + firstChanged.length + 1
  const out = [header]
  let kept = 0
  const keptMap = file.hunks.map(() => [])
  const includeHeader = file.hunks.map(() => false)
  if (normal) {
    const changesBudget = remaining - headersCost - (noteWorst.length + 1)
    let used = 0
    let stop = false
    for (let hi = 0; hi < file.hunks.length && !stop; hi += 1) {
      includeHeader[hi] = true
      for (const display of changedByHunk[hi]) {
        const cost = display.length + 1
        if (used + cost > changesBudget) {
          stop = true
          break
        }
        keptMap[hi].push(display)
        used += cost
        kept += 1
      }
    }
    for (let hi = 0; hi < file.hunks.length; hi += 1) {
      if (!includeHeader[hi]) continue
      out.push(hunkHeaders[hi])
      out.push(...keptMap[hi])
    }
    out.push(`  … 已裁剪：保留 ${kept}/${totalChanged} 行变更（其余变更行因预算省略）`)
  } else {
    let left = remaining
    let stop = false
    for (let hi = 0; hi < file.hunks.length && !stop; hi += 1) {
      const hdr = hunkHeaders[hi]
      const changes = changedByHunk[hi]
      if (kept === 0 && changes.length > 0) {
        // 极紧预算：先保证至少一条变更行可见；hunk 头在放得下“头 + 一小段变更”时才占位
        const minLineCost = Math.min(changes[0].length, 24) + 1
        if (hdr.length + 1 + minLineCost <= left) {
          includeHeader[hi] = true
          left -= hdr.length + 1
          const firstCost = changes[0].length + 1
          if (firstCost <= left) {
            keptMap[hi].push(changes[0])
            left -= firstCost
          } else {
            const display = clipText(changes[0], Math.max(8, Math.min(left - 1, changeClip)))
            keptMap[hi].push(display)
            left -= display.length + 1
          }
          kept += 1
          for (const display of changes.slice(1)) {
            const cost = display.length + 1
            if (cost > left) {
              stop = true
              break
            }
            keptMap[hi].push(display)
            left -= cost
            kept += 1
          }
        } else {
          // 连 hunk 头都放不下：直接保留一条裁剪后的关键变更行
          const avail = left - 1
          if (avail >= 12) {
            const display = clipText(changes[0], Math.min(avail, changeClip))
            keptMap[hi].push(display)
            left -= display.length + 1
            kept += 1
          }
          stop = true
        }
        continue
      }
      if (hdr.length + 1 > left) break
      includeHeader[hi] = true
      left -= hdr.length + 1
      for (const display of changes) {
        const cost = display.length + 1
        if (cost > left) {
          stop = true
          break
        }
        keptMap[hi].push(display)
        left -= cost
        kept += 1
      }
    }
    for (let hi = 0; hi < file.hunks.length; hi += 1) {
      if (includeHeader[hi]) out.push(hunkHeaders[hi])
      if (keptMap[hi].length > 0) out.push(...keptMap[hi])
    }
    if (kept > 0) {
      const note = `  … 已裁剪：保留 ${kept}/${totalChanged} 行变更（预算裁剪）`
      if (note.length + 1 <= left) out.push(note)
    }
  }
  return { lines: out, keptChanged: kept, totalChanged, complete: false }
}

function planGitDiffBlocks(ordered, avail) {
  let remaining = Math.max(0, avail)
  const plan = new Map()
  for (const file of ordered) {
    const full = fullDiffLines(file)
    plan.set(file.idx, { mode: 'unset', full, fullCost: lineCost(full), lines: [], file })
  }
  // Pass A：完整保留（按重要性 + 小 diff 优先）
  for (const file of ordered) {
    const entry = plan.get(file.idx)
    if (entry.mode !== 'unset') continue
    if (entry.fullCost <= remaining) {
      entry.mode = 'full'
      entry.lines = entry.full
      remaining -= entry.fullCost
    }
  }
  // Pass B：省略未变更上下文，保留全部 hunk 头与变更行
  for (const file of ordered) {
    const entry = plan.get(file.idx)
    if (entry.mode !== 'unset') continue
    if (!file.hasContext) continue
    const compact = compactDiffLines(file)
    const cost = lineCost(compact)
    if (cost <= remaining) {
      entry.mode = 'compact'
      entry.lines = compact
      entry.cost = cost
      remaining -= cost
    }
  }
  // Pass C：裁剪变更行；尽量让每个剩余文件至少保留关键差异行
  const rest = ordered.filter((file) => plan.get(file.idx).mode === 'unset')
  for (let j = 0; j < rest.length; j += 1) {
    const file = rest[j]
    const entry = plan.get(file.idx)
    const countLeft = rest.length - j
    if (remaining <= 0) {
      entry.mode = 'omitted'
      continue
    }
    const share = Math.floor(remaining / countLeft)
    const trunc = truncatedDiffLines(file, share)
    if (trunc.complete) {
      entry.mode = 'full'
      entry.lines = trunc.lines
      remaining -= lineCost(trunc.lines)
      continue
    }
    if (trunc.keptChanged === 0 && (file.additions + file.deletions) > 0) {
      entry.mode = 'omitted'
      continue
    }
    entry.mode = 'truncated'
    entry.lines = trunc.lines
    entry.keptChanged = trunc.keptChanged
    entry.totalChanged = trunc.totalChanged
    entry.cost = lineCost(trunc.lines)
    remaining -= entry.cost
  }
  return plan
}

function buildDiffSummary(ordered, plan) {
  let full = 0
  let trimmed = 0
  let totalAdd = 0
  let totalDel = 0
  const trimmedParts = []
  for (const file of ordered) {
    totalAdd += file.additions
    totalDel += file.deletions
    const entry = plan.get(file.idx)
    if (entry.mode === 'full') full += 1
    else {
      trimmed += 1
      if (entry.mode === 'compact') trimmedParts.push(`${file.path}(省略上下文)`)
      else if (entry.mode === 'truncated') trimmedParts.push(`${file.path}(保留 ${entry.keptChanged}/${entry.totalChanged} 变更行)`)
      else if (entry.mode === 'omitted') trimmedParts.push(`${file.path}(+${file.additions}/-${file.deletions}，预算不足未展开)`)
      else trimmedParts.push(`${file.path}(未处理)`)
    }
  }
  const lines = [
    '# Git Diff 摘要',
    `文件 ${ordered.length} 个；总变更 +${totalAdd}/-${totalDel}；完整保留 ${full} 个；裁剪 ${trimmed} 个`,
  ]
  if (trimmed > 0) {
    let listing = trimmedParts.join('; ')
    if (listing.length > 320) listing = `${clipText(trimmedParts.slice(0, 5).join('; '), 260)}; 等共 ${trimmed} 个`
    lines.push(clipText(`裁剪文件: ${listing}`, 360))
  }
  return { lines, full, trimmed, totalAdd, totalDel }
}

function foldGitDiff(rawText, budget) {
  const lines = String(rawText).split(/\r?\n/)
  const files = []
  if (lines.some((line) => line.startsWith('diff --git '))) {
    const sections = []
    let current = null
    for (const line of lines) {
      if (line.startsWith('diff --git ')) {
        if (current) sections.push(current)
        current = [line]
      } else if (current) {
        current.push(line)
      }
    }
    if (current) sections.push(current)
    for (const sec of sections) {
      const paths = pathFromDiffGitLine(sec[0])
      const file = {
        oldPath: paths.oldPath,
        newPath: paths.newPath,
        path: paths.newPath || paths.oldPath || '(unified diff)',
        additions: 0,
        deletions: 0,
        hunks: [],
        binary: false,
        hasOldNull: false,
        hasNewNull: false,
        generatedHint: false,
      }
      parseDiffFileBody(sec.slice(1), file)
      finalizeDiffFile(file)
      files.push(file)
    }
  } else {
    const sections = splitPlainUnified(lines)
    for (const sec of sections) {
      const file = {
        oldPath: '',
        newPath: '',
        path: '',
        additions: 0,
        deletions: 0,
        hunks: [],
        binary: false,
        hasOldNull: false,
        hasNewNull: false,
        generatedHint: false,
      }
      parseDiffFileBody(sec, file)
      finalizeDiffFile(file)
      if (file.hunks.length > 0 || file.path) files.push(file)
    }
  }
  if (files.length === 0) return null
  const ordered = files
    .map((file, idx) => {
      const changed = file.additions + file.deletions
      const hasContext = file.hunks.some((hunk) => hunk.lines.some((line) => line.startsWith(' ') || line === ''))
      const generated = Boolean(file.generatedHint) || isGeneratedPath(file.path) || isGeneratedPath(file.oldPath)
      return { ...file, idx, changed, hasContext, generated }
    })
    .sort((a, b) => Number(a.generated) - Number(b.generated) || a.changed - b.changed || a.idx - b.idx)

  let best = null
  let reserve = Math.min(190, Math.max(0, Math.floor(budget * 0.5)))
  const tried = new Set()
  for (let iter = 0; iter < 12; iter += 1) {
    const key = Math.floor(reserve)
    if (tried.has(key)) break
    tried.add(key)
    const avail = Math.max(0, budget - reserve)
    const plan = planGitDiffBlocks(ordered, avail)
    const summary = buildDiffSummary(ordered, plan)
    const blockLines = []
    for (const file of ordered) {
      const entry = plan.get(file.idx)
      if (entry.lines && entry.lines.length > 0) blockLines.push(...entry.lines)
    }
    const bodyLines = [...summary.lines, ...blockLines]
    const body = bodyLines.join('\n')
    if (body.length <= budget) {
      if (!best || body.length > best.body.length) best = { body, summary, plan, ordered }
      const slack = budget - body.length
      if (slack <= 1) break
      // 有富余预算：尝试扩大正文可用额度，直到下一步会超出 budget
      reserve = Math.max(0, reserve - slack + 1)
    } else {
      const over = body.length - budget
      reserve += over + 2
      if (reserve > budget) {
        if (best) break
        // 连摘要都放不下时取最小正文
        best = { body, summary, plan, ordered }
        break
      }
    }
  }
  if (!best) best = { body: '', summary: { full: 0, trimmed: ordered.length, totalAdd: 0, totalDel: 0 }, plan: new Map(), ordered }
  let body = best.body
  if (body.length > budget) body = clipText(body, budget)
  if (!body) return null
  const detail = `Git Diff：${ordered.length} 个文件，+${best.summary.totalAdd}/-${best.summary.totalDel}，完整保留 ${best.summary.full}、裁剪 ${best.summary.trimmed}`
  return { body, detail }
}

// ---------------------------------------------------------------------------
// test-report：汇总 + 失败块 + 关键堆栈
// ---------------------------------------------------------------------------

function isStackFrameLine(trimmed) {
  return (
    /^at\s+/.test(trimmed) ||
    /^❯\s+\S+:\d+/.test(trimmed) ||
    /^›\s+\S+:\d+/.test(trimmed) ||
    /^File\s+".+",\s+line\s+\d+/.test(trimmed)
  )
}

function isAppFrame(line) {
  if (/node_modules|node:internal|\(node:|internal\/modules/.test(line)) return false
  if (/(?:^|[\s(\/\\])(?:src|tests?|lib|app|apps|packages|__tests__|spec)[\/\\]/.test(line)) return true
  if (/\.(?:test|spec)\.[cm]?[jt]sx?\b/.test(line)) return true
  if (/\.[cm]?[jt]sx?:\d+(?::\d+)?/.test(line)) return true
  if (/\.(?:py|go|rs|java|rb|php|cs):\d+/.test(line)) return true
  return false
}

function selectKeyFrames(frames, maxFrames) {
  if (!frames.length) return { chosen: [], omitted: 0 }
  const app = frames.filter(isAppFrame)
  let chosen
  if (app.length > 0) {
    chosen = app.slice(0, maxFrames)
  } else {
    const nonInternal = frames.filter((line) => !/node:internal|internal\/modules|\(node:/.test(line))
    chosen = (nonInternal.length ? nonInternal : frames).slice(0, Math.min(2, maxFrames))
  }
  return { chosen, omitted: frames.length - chosen.length }
}

function compressGenericFailure(startIdx, nameLine, bodyLines, maxErrorLines) {
  const content = []
  const frames = []
  for (const raw of bodyLines) {
    const line = String(raw).replace(/\s+$/, '')
    if (!line.trim()) continue
    const trimmed = line.trim()
    if (isStackFrameLine(trimmed)) frames.push(clipText(trimmed, 320))
    else content.push(clipText(trimmed, 360))
  }
  const frameInfo = selectKeyFrames(frames, 5)
  const selectedFrames = frameInfo.chosen
  const contentCap = Math.max(1, maxErrorLines - selectedFrames.length)
  const selectedContent = content.slice(0, contentCap)
  const coreCount = Math.min(selectedContent.length, Math.min(3, maxErrorLines))
  let core = selectedContent.slice(0, coreCount)
  const extra = [...selectedContent.slice(coreCount), ...selectedFrames]
  if (core.length === 0 && extra.length > 0) core = [extra.shift()]
  return {
    startIdx,
    nameLine: clipText(nameLine, 260),
    core,
    extra,
    omittedStack: frameInfo.omitted,
    omittedDetail: content.length - selectedContent.length,
  }
}

const JEST_SUMMARY_RE = [
  /^(?:Test Suites|Tests|Snapshots|Time|Start at):/,
  /^(?:Test Files|Tests|Start at|Duration|Snapshots)\s{2,}\S/,
  /^Ran all test suites\b/,
]

function isJestSummaryLine(line) {
  return JEST_SUMMARY_RE.some((re) => re.test(line))
}

function isJestBoundary(line) {
  return (
    isJestSummaryLine(line) ||
    /^(?:PASS|FAIL)\s+\S/.test(line) ||
    /^\s*[✓✔✕✖×]\s+\S/.test(line)
  )
}

function parseJestLike(lines, maxErrorLines) {
  const failures = []
  const summary = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (isJestSummaryLine(line) || /^FAIL\s+\S/.test(line) || /^\s*[✕✖×]\s+\S/.test(line)) {
      summary.push({ idx: i, line: clipText(line.trim(), 300) })
    }
  }
  const hasBullets = lines.some((line) => /^\s*●/.test(line))
  if (hasBullets) {
    for (let i = 0; i < lines.length; i += 1) {
      if (!/^\s*●/.test(lines[i])) continue
      let j = i + 1
      while (j < lines.length && !/^\s*●/.test(lines[j]) && !isJestBoundary(lines[j])) j += 1
      failures.push(compressGenericFailure(i, lines[i].trim(), lines.slice(i + 1, j), maxErrorLines))
      i = j - 1
    }
  } else {
    for (let i = 0; i < lines.length; i += 1) {
      if (!/^FAIL\s+\S/.test(lines[i])) continue
      let j = i + 1
      while (j < lines.length && !/^FAIL\s+\S/.test(lines[j]) && !isJestBoundary(lines[j])) j += 1
      failures.push(compressGenericFailure(i, lines[i].trim(), lines.slice(i + 1, j), maxErrorLines))
      i = j - 1
    }
    if (failures.length === 0) {
      for (let i = 0; i < lines.length; i += 1) {
        if (/^\s*[✕✖×]\s+\S/.test(lines[i])) {
          failures.push(compressGenericFailure(i, lines[i].trim(), [], maxErrorLines))
        }
      }
    }
  }
  return { summary, failures }
}

function compressPytestBlock(startIdx, name, bodyLines, maxErrorLines) {
  const picked = new Map()
  const eLines = []
  const pointerLines = []
  const locLines = []
  for (let i = 0; i < bodyLines.length; i += 1) {
    const trimmed = String(bodyLines[i]).trim()
    if (!trimmed) continue
    if (/^E(\s|$)/.test(trimmed)) eLines.push({ i, text: clipText(trimmed, 320) })
    else if (trimmed.startsWith('>')) {
      pointerLines.push({ i, text: clipText(trimmed, 320) })
      if (i > 0) {
        const prev = String(bodyLines[i - 1]).trim()
        if (prev) pointerLines.push({ i: i - 1, text: clipText(prev, 320) })
      }
    } else if (/^\S+:\d+:\s*\S/.test(trimmed) && !/^E\s/.test(trimmed)) {
      locLines.push({ i, text: clipText(trimmed, 320) })
    }
  }
  for (const entry of eLines.slice(0, 8)) picked.set(entry.i, entry.text)
  for (const entry of pointerLines.slice(0, 8)) picked.set(entry.i, entry.text)
  for (const entry of locLines.slice(-2)) picked.set(entry.i, entry.text)
  let ordered = [...picked.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1])
  if (ordered.length === 0) {
    const nonEmpty = bodyLines.map((l) => String(l).trim()).filter(Boolean).slice(0, maxErrorLines)
    ordered = nonEmpty.map((l) => clipText(l, 320))
  }
  const shown = ordered.slice(0, maxErrorLines)
  const omittedDetail = Math.max(0, ordered.length - shown.length)
  const coreCount = Math.min(shown.length, Math.min(3, maxErrorLines))
  let core = shown.slice(0, coreCount)
  const extra = shown.slice(coreCount)
  if (core.length === 0 && extra.length > 0) core = [extra.shift()]
  return {
    startIdx,
    nameLine: `FAIL ${clipText(String(name).trim(), 220)}`,
    core,
    extra,
    omittedStack: 0,
    omittedDetail,
  }
}

function parsePytest(lines, maxErrorLines) {
  const failures = []
  const summary = []
  const shortOutcome = []
  let inShort = false
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (/^=+ short test summary info =+$/.test(line)) {
      inShort = true
      summary.push({ idx: i, line: clipText(trimmed, 300) })
      continue
    }
    if (inShort) {
      if (/^=+ .+ =+$/.test(line)) {
        inShort = false
        summary.push({ idx: i, line: clipText(trimmed, 300) })
        continue
      }
      if (/^(?:FAILED|ERROR)\s+/.test(trimmed)) {
        summary.push({ idx: i, line: clipText(trimmed, 300) })
        shortOutcome.push({ idx: i, line: trimmed })
        continue
      }
      if (trimmed) inShort = false
      continue
    }
    if (
      /^=+ test session starts =+$/.test(line) ||
      /^=+ .*\b(?:passed|failed|errors?|skipped|xfailed|xpassed|no tests ran|in \d+(?:\.\d+)?s)\b.* =+$/.test(line) ||
      /^collected \d+ items?/.test(line) ||
      /^platform .*pytest/.test(line)
    ) {
      summary.push({ idx: i, line: clipText(trimmed, 300) })
    }
  }
  // FAILURES / ERRORS 段
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^=+ (?:FAILURES|ERRORS) =+$/.test(lines[i].trim())) continue
    let j = i + 1
    while (j < lines.length && !/^=+ .+ =+$/.test(lines[j].trim())) j += 1
    let curName = null
    let curStart = -1
    let curBody = []
    const flush = () => {
      if (curName != null) failures.push(compressPytestBlock(curStart, curName, curBody, maxErrorLines))
      curName = null
      curStart = -1
      curBody = []
    }
    for (let k = i + 1; k < j; k += 1) {
      const m = /^_{3,}\s*(.+?)\s*_{3,}$/.exec(lines[k].trim())
      if (m) {
        flush()
        curName = m[1]
        curStart = k
      } else if (curName != null) {
        curBody.push(lines[k])
      }
    }
    flush()
    i = j - 1
  }
  if (failures.length === 0 && shortOutcome.length > 0) {
    for (const entry of shortOutcome) {
      failures.push({
        startIdx: entry.idx,
        nameLine: clipText(entry.line, 260),
        core: [],
        extra: [],
        omittedStack: 0,
        omittedDetail: 0,
      })
    }
  }
  return { summary, failures }
}

function parseGoTest(lines, maxErrorLines) {
  const failures = []
  const summary = []
  const failLines = []
  const okLines = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^FAIL\s+\S+/.test(line)) failLines.push({ idx: i, line: clipText(line.trim(), 300) })
    else if (/^ok\s+\S+/.test(line)) okLines.push({ idx: i, line: clipText(line.trim(), 300) })
    else if (/^(?:FAIL|PASS)$/.test(line.trim())) summary.push({ idx: i, line: line.trim() })
  }
  if (failLines.length > 0) {
    summary.push(...failLines)
  } else if (okLines.length > 6) {
    summary.push(...okLines.slice(0, 3), { idx: okLines[0].idx + 0.1, line: `… 另有 ${okLines.length - 6} 个 ok 包已省略` }, ...okLines.slice(-3))
  } else {
    summary.push(...okLines)
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^--- FAIL:/.test(lines[i])) continue
    let j = i + 1
    while (j < lines.length) {
      const next = lines[j]
      if (
        /^--- (?:FAIL|PASS|SKIP):/.test(next) ||
        /^(?:FAIL|ok|PASS)\s/.test(next) ||
        /^(?:PASS|FAIL)$/.test(next.trim()) ||
        /^=== RUN\b/.test(next) ||
        /^=== (?:PAUSE|CONT)\b/.test(next)
      ) {
        break
      }
      j += 1
    }
    failures.push(compressGenericFailure(i, lines[i].trim(), lines.slice(i + 1, j), maxErrorLines))
    i = j - 1
  }
  return { summary, failures }
}

function parseCargoTest(lines, maxErrorLines) {
  const failures = []
  const summary = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    if (/^test result:/.test(line)) summary.push({ idx: i, line: clipText(line.trim(), 300) })
  }
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^---- (.+) stdout ----$/.exec(lines[i].trim())
    if (!m) continue
    let j = i + 1
    while (j < lines.length) {
      const trimmed = lines[j].trim()
      if (/^---- .+ stdout ----$/.test(trimmed) || /^failures:\s*$/.test(trimmed) || /^test result:/.test(trimmed) || /^running \d+ tests?/.test(trimmed)) break
      j += 1
    }
    failures.push(compressGenericFailure(i, `FAIL ${m[1]}`, lines.slice(i + 1, j), maxErrorLines))
    i = j - 1
  }
  if (failures.length === 0) {
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^test\s+(.+?)\s+\.\.\.\s+FAILED\b/.exec(lines[i].trim())
      if (m) failures.push(compressGenericFailure(i, `FAIL ${m[1]}`, [], maxErrorLines))
    }
  }
  return { summary, failures }
}

function parseTap(lines, maxErrorLines) {
  const failures = []
  const summary = []
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const trimmed = line.trim()
    if (/^TAP version \d+/i.test(trimmed) || /^1\.\.\d+$/.test(trimmed) || /^# (?:tests|pass|fail|ok|skipped|todo|cancelled)\b/i.test(trimmed) || /^Bail out!/i.test(trimmed)) {
      summary.push({ idx: i, line: clipText(trimmed, 300) })
    }
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^not ok\b/.test(lines[i])) continue
    let j = i + 1
    while (j < lines.length) {
      const next = lines[j]
      if (/^(?:not ok|ok)\b/.test(next) || /^1\.\.\d+$/.test(next.trim()) || /^# /.test(next) || /^TAP version \d+/i.test(next.trim()) || /^Bail out!/i.test(next.trim())) break
      j += 1
    }
    const body = lines.slice(i + 1, j)
    // TAP 的 message 行比 --- / ... 分隔线更有信息量，放到内容最前
    const messageIdx = body.findIndex((l) => /^\s*message:\s*/i.test(l))
    if (messageIdx > 0) {
      const [messageLine] = body.splice(messageIdx, 1)
      body.unshift(messageLine)
    }
    failures.push(compressGenericFailure(i, lines[i].trim(), body, maxErrorLines))
    i = j - 1
  }
  return { summary, failures }
}

function fitSummaryKeepingTail(summaryLines, budget) {
  const allCost = lineCost(summaryLines)
  if (allCost <= budget) return { lines: [...summaryLines], omitted: 0, used: allCost }
  if (budget <= 0) return { lines: [], omitted: summaryLines.length, used: 0 }
  const chosenIdx = new Set()
  let used = 0
  for (let i = summaryLines.length - 1; i >= 0; i -= 1) {
    const cost = summaryLines[i].length + 1
    if (used + cost > budget) break
    chosenIdx.add(i)
    used += cost
  }
  for (let i = 0; i < summaryLines.length; i += 1) {
    if (chosenIdx.has(i)) continue
    const cost = summaryLines[i].length + 1
    if (used + cost > budget) continue
    chosenIdx.add(i)
    used += cost
  }
  let omitted = summaryLines.length - chosenIdx.size
  const lines = [...chosenIdx].sort((a, b) => a - b).map((i) => summaryLines[i])
  let note = omitted > 0 ? `  … 另有 ${omitted} 行汇总因预算省略` : ''
  while (note && lines.length > 0 && used + note.length + 1 > budget) {
    // 优先丢弃靠前的非末尾汇总行
    const removed = lines.shift()
    used -= removed.length + 1
    omitted += 1
    note = `  … 另有 ${omitted} 行汇总因预算省略`
  }
  if (note && used + note.length + 1 <= budget) {
    lines.push(note)
    used += note.length + 1
  }
  return { lines, omitted, used }
}

function foldTestReport(rawText, budget, maxErrorLines, config) {
  const stripped = stripAnsi(rawText)
  const text = stripped.replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const hadAnsi = stripped !== rawText
  const jestLike =
    /^\s*●\s/m.test(text) ||
    /^Test Suites:/m.test(text) ||
    /^Test Files\b/m.test(text) ||
    /^FAIL\s+\S+\.(?:test|spec)\./m.test(text) ||
    (/^\s*[✕×]\s+\S/m.test(text) && /^Tests:/m.test(text))
  const pytestLike =
    /^=+ test session starts =+$/m.test(text) ||
    /^=+ FAILURES =+$/m.test(text) ||
    /^=+ short test summary info =+$/m.test(text) ||
    /^FAILED \S+::\S+/m.test(text) ||
    /^=+ .*\b(?:passed|failed|errors?)\b.* in \d+(?:\.\d+)?s =+$/m.test(text)
  const goLike =
    /^--- FAIL:/m.test(text) ||
    (/^FAIL\t/m.test(text) && /^(?:ok\s+|--- (?:PASS|FAIL):)/m.test(text)) ||
    (/^ok\s+\S+\s+\d+(?:\.\d+)?s$/m.test(text) && /^--- /m.test(text))
  const cargoLike =
    /^---- .+ stdout ----$/m.test(text) ||
    /^test result:\s*(?:ok|FAILED)\./m.test(text) ||
    /^test\s+.+\s+\.\.\.\s+FAILED$/m.test(text)
  const tapLike =
    /^not ok\b/m.test(text) ||
    (/^TAP version \d+/im.test(text) && /^(?:ok|not ok)\s+\d+/m.test(text)) ||
    (/^1\.\.\d+$/m.test(text) && /^# (?:tests|pass|fail) \d+$/m.test(text))

  const parsedSummary = []
  let failures = []
  let anyParser = false
  const runParser = (enabled, fn) => {
    if (!enabled) return
    anyParser = true
    try {
      const result = fn()
      parsedSummary.push(...result.summary)
      failures.push(...result.failures)
    } catch {
      // 单个格式解析失败不影响其它格式与安全回退
    }
  }
  runParser(jestLike, () => parseJestLike(lines, maxErrorLines))
  runParser(pytestLike, () => parsePytest(lines, maxErrorLines))
  runParser(goLike, () => parseGoTest(lines, maxErrorLines))
  runParser(cargoLike, () => parseCargoTest(lines, maxErrorLines))
  runParser(tapLike, () => parseTap(lines, maxErrorLines))

  const summaryMap = new Map()
  for (const entry of parsedSummary) {
    if (!summaryMap.has(entry.idx)) summaryMap.set(entry.idx, clipText(entry.line, 300))
  }
  if (!anyParser) {
    const universal = [
      /^Test Suites:/,
      /^Tests:/,
      /^Test Files\b/,
      /\btest result:\s*(?:ok|FAILED)\b/,
      /^Ran \d+ tests? in /,
      /^=+ .*\b(?:passed|failed)\b.* =+$/,
      /^TAP version \d+/i,
      /^# (?:tests|pass|fail) \d+$/i,
    ]
    for (let i = 0; i < lines.length; i += 1) {
      if (universal.some((re) => re.test(lines[i]))) summaryMap.set(i, clipText(lines[i].trim(), 300))
    }
    const errRe = /^\s*(?:FAIL(?:ED)?\b|ERROR\b|✗|✕|×|not ok\b|--- FAIL|●\s|AssertionError\b|(?:[A-Za-z]*Error):\s|panic:)/
    for (let i = 0; i < lines.length; i += 1) {
      if (errRe.test(lines[i])) failures.push(compressGenericFailure(i, lines[i].trim(), [], maxErrorLines))
    }
  }
  failures.sort((a, b) => a.startIdx - b.startIdx)
  if (summaryMap.size === 0 && failures.length === 0) {
    const headCount = Math.max(1, Math.min(config.headLines || 1, 10))
    const tailCount = Math.max(1, Math.min(config.tailLines || 1, 8))
    const head = lines.slice(0, headCount)
    const tailStart = Math.max(head.length, lines.length - tailCount)
    const tail = lines.slice(tailStart)
    const picked = [...head, ...tail].map((line) => clipText(line.trim(), 200)).filter(Boolean)
    picked.forEach((line, i) => summaryMap.set(i, line))
    if (summaryMap.size === 0) summaryMap.set(0, clipText(rawText.slice(0, 200), 200))
  }
  const summaryLines = [...summaryMap.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1])

  const out = ['# 测试报告摘要（test-report）']
  let remaining = budget - lineCost(out)
  const summaryTotalCost = lineCost(summaryLines)
  let summaryFit = { lines: [], omitted: 0 }
  if (summaryLines.length > 0) {
    const summaryBudget = Math.min(summaryTotalCost, Math.max(60, Math.floor(remaining * 0.42)))
    if (summaryTotalCost <= summaryBudget) summaryFit = { lines: [...summaryLines], omitted: 0 }
    else summaryFit = fitSummaryKeepingTail(summaryLines, summaryBudget)
    out.push(...summaryFit.lines)
  }
  const failTitle = failures.length > 0 ? `## 失败用例（共 ${failures.length} 个）` : '## 失败用例: 未发现失败用例'
  out.push(failTitle)
  remaining = budget - lineCost(out)
  const noteReserve = Math.min(140, Math.max(36, Math.floor(Math.max(0, remaining) * 0.22)))
  const avail = Math.max(0, remaining - noteReserve)
  let omittedFailures = 0
  let omittedExtraByBudget = 0
  if (failures.length > 0) {
    if (avail <= 0) {
      omittedFailures = failures.length
    } else {
      const coresFull = failures.map((f) => {
        let core = [...f.core]
        const extra = [...f.extra]
        if (core.length === 0 && extra.length > 0) core = [extra.shift()]
        return { nameLine: f.nameLine, core, extra, omittedStack: f.omittedStack, omittedDetail: f.omittedDetail }
      })
      let coreCost = coresFull.reduce((sum, f) => sum + lineCost([f.nameLine, ...f.core]), 0)
      let cores = coresFull.map((f) => ({ ...f, coreUsed: [...f.core] }))
      const makeCompactCores = (cap) =>
        coresFull.map((f) => {
          if (f.core.length > 0) {
            return {
              ...f,
              coreUsed: [clipText(f.core[0], cap)],
              extra: [...f.core.slice(1), ...f.extra],
            }
          }
          const first = f.extra.length > 0 ? clipText(f.extra[0], cap) : ''
          return {
            ...f,
            coreUsed: first ? [first] : [],
            extra: f.extra.length > 0 ? f.extra.slice(1) : f.extra,
          }
        })
      if (coreCost > avail) {
        // 预算偏紧时把核心压缩成“名称 + 首条错误行（截断）”，尽量保留每个失败
        cores = makeCompactCores(100)
        coreCost = cores.reduce((sum, f) => sum + lineCost([f.nameLine, ...f.coreUsed]), 0)
      }
      if (coreCost > avail) {
        // 更紧的预算：继续缩短首条错误摘要，让每个失败至少保留“名称 + 关键错误片段”
        const nameTotal = coresFull.reduce((sum, f) => sum + f.nameLine.length + 1, 0)
        if (nameTotal + coresFull.length * 10 <= avail) {
          const cap = Math.max(8, Math.min(100, Math.floor((avail - nameTotal) / coresFull.length) - 3))
          cores = makeCompactCores(cap)
          coreCost = cores.reduce((sum, f) => sum + lineCost([f.nameLine, ...f.coreUsed]), 0)
        }
      }
      const included = []
      let usedCore = 0
      for (const f of cores) {
        const cost = lineCost([f.nameLine, ...f.coreUsed])
        if (usedCore + cost <= avail) {
          included.push(f)
          usedCore += cost
        } else {
          omittedFailures += 1
        }
      }
      let carry = Math.max(0, avail - usedCore)
      const extraCounts = included.map(() => 0)
      for (let i = 0; i < included.length; i += 1) {
        const fair = Math.floor(carry / (included.length - i))
        const f = included[i]
        let usedHere = 0
        while (extraCounts[i] < f.extra.length) {
          const cost = f.extra[extraCounts[i]].length + 1
          if (usedHere + cost > fair) break
          usedHere += cost
          extraCounts[i] += 1
        }
        carry -= usedHere
      }
      for (let i = 0; i < included.length && carry > 0; i += 1) {
        const f = included[i]
        while (extraCounts[i] < f.extra.length) {
          const cost = f.extra[extraCounts[i]].length + 1
          if (cost > carry) break
          carry -= cost
          extraCounts[i] += 1
        }
      }
      for (let i = 0; i < included.length; i += 1) {
        const f = included[i]
        out.push(f.nameLine, ...f.coreUsed, ...f.extra.slice(0, extraCounts[i]))
        omittedExtraByBudget += f.extra.length - extraCounts[i]
      }
    }
  }
  const totalOmittedStack = failures.reduce((sum, f) => sum + (f.omittedStack || 0), 0)
  const totalOmittedDetail = failures.reduce((sum, f) => sum + (f.omittedDetail || 0), 0)
  const totalOmittedLines = totalOmittedStack + totalOmittedDetail + omittedExtraByBudget
  let note
  if (failures.length === 0) {
    note = '说明: 未发现失败用例；已省略通过用例明细/进度输出'
  } else {
    note = `说明: ${hadAnsi ? '已忽略 ANSI 颜色码；' : ''}已省略通过明细/进度；失败详情省略 ${totalOmittedLines} 行（堆栈/细节）`
    if (omittedFailures > 0) note += `，${omittedFailures} 个失败用例因预算省略`
  }
  if (summaryFit.omitted > 0) note += `；汇总省略 ${summaryFit.omitted} 行`
  const noteAvail = budget - lineCost(out) - 1
  if (noteAvail >= 12) out.push(clipText(note, Math.max(12, Math.min(note.length, noteAvail - 6)) ))
  while (lineCost(out) > budget && out.length > 3) out.pop()
  const body = out.join('\n')
  const detail = `测试报告：汇总 ${summaryLines.length} 行；失败 ${failures.length - omittedFailures}/${failures.length} 个${totalOmittedLines ? `，省略 ${totalOmittedLines} 行堆栈/细节` : ''}`
  return { body, detail }
}

// ---------------------------------------------------------------------------
// 终端日志：保留首尾、错误/警告及邻近上下文，重复模板折叠为计数
// ---------------------------------------------------------------------------

const TERMINAL_ERROR_RE = /\b(?:error|fatal|panic|exception|critical|failed|failure|traceback|segfault)\b|错误|失败|异常|致命|崩溃/i
const TERMINAL_WARN_RE = /\b(?:warn|warning|deprecated)\b|警告|告警/i
const TERMINAL_STACK_RE = /^(?:at\s+\S+|File\s+".+",\s+line\s+\d+|Caused by:|Traceback\s+\(|\.{3}\s+\d+\s+more$)/i

function terminalSeverity(line) {
  if (TERMINAL_ERROR_RE.test(line)) return 'error'
  if (TERMINAL_WARN_RE.test(line)) return 'warn'
  if (TERMINAL_STACK_RE.test(line)) return 'stack'
  return null
}

function terminalTemplate(line) {
  return stripAnsi(line).trim()
    .replace(/\b\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?Z?\b/g, '<TS>')
    .replace(/\b\d{4}[-/]\d{2}[-/]\d{2}\b/g, '<DATE>')
    .replace(/\b\d{1,2}:\d{2}:\d{2}(?:[.,]\d+)?\b/g, '<TIME>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<UUID>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<HEX>')
    .replace(/\d+(?:\.\d+)?/g, '<N>')
    .replace(/\s+/g, ' ')
}

function terminalDisplayLine(entry, tag) {
  const text = clipText(entry.line.replace(/\t/g, '  ').trimEnd(), 320)
  return `  L${entry.idx + 1}${tag ? ` ${tag}` : ''}: ${text || '（空行）'}`
}

function foldTerminalLog(rawText, budget, config) {
  const hadAnsi = stripAnsi(rawText) !== rawText
  const normalized = stripAnsi(rawText).replace(/\r\n?/g, '\n')
  const rawLines = normalized.split('\n')
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') rawLines.pop()
  if (rawLines.length < 4) return null
  const entries = rawLines.map((line, idx) => ({
    idx,
    line,
    severity: terminalSeverity(line),
    template: terminalTemplate(line),
  }))
  const groups = new Map()
  for (const entry of entries) {
    let group = groups.get(entry.template)
    if (!group) {
      group = { template: entry.template, entries: [], first: entry, severity: entry.severity }
      groups.set(entry.template, group)
    }
    group.entries.push(entry)
    if (entry.severity === 'error') group.severity = 'error'
    else if (entry.severity === 'warn' && group.severity !== 'error') group.severity = 'warn'
  }

  // 错误/警告按模板去重：重复三次及以上仅展示首尾实例，其余由计数与落盘原文覆盖。
  const primary = new Set()
  for (const wanted of ['error', 'warn']) {
    for (const group of groups.values()) {
      if (group.severity !== wanted) continue
      const same = group.entries.filter((entry) => entry.severity === wanted)
      if (same.length === 0) continue
      const picks = same.length >= 3 ? [same[0], same[same.length - 1]] : same
      for (const entry of picks) {
        if (primary.size >= config.maxErrorLines) break
        primary.add(entry.idx)
      }
      if (primary.size >= config.maxErrorLines) break
    }
    if (primary.size >= config.maxErrorLines) break
  }

  // 关键上下文：每条关键错误/警告保留前一行，并保留紧随其后的少量堆栈帧。
  const context = new Set()
  const addContext = (idx) => {
    if (idx < 0 || idx >= entries.length || primary.has(idx) || context.has(idx)) return
    context.add(idx)
  }
  for (const idx of [...primary].sort((a, b) => a - b)) {
    if (context.size >= config.maxErrorLines * 2) break
    addContext(idx - 1)
    addContext(idx + 1)
    if (entries[idx].severity === 'error') {
      for (let next = idx + 1; next < entries.length && next <= idx + 4; next += 1) {
        if (!TERMINAL_STACK_RE.test(entries[next].line.trim())) break
        addContext(next)
      }
    }
  }
  const evidence = [...primary, ...context].sort((a, b) => a - b)
  const evidenceSet = new Set(evidence)
  const errorCount = entries.filter((entry) => entry.severity === 'error').length
  const warnCount = entries.filter((entry) => entry.severity === 'warn').length

  const headLimit = Math.max(1, Math.min(config.headLines || 1, 40))
  const tailLimit = Math.max(0, Math.min(config.tailLines || 0, 24))
  const headEntries = entries.slice(0, headLimit).filter((entry) => !evidenceSet.has(entry.idx))
  const shownHeadSet = new Set(headEntries.map((entry) => entry.idx))
  const tailStart = Math.max(0, entries.length - tailLimit)
  const tailEntries = entries.slice(tailStart).filter((entry) => !evidenceSet.has(entry.idx) && !shownHeadSet.has(entry.idx))

  const repeatGroups = [...groups.values()]
    .filter((group) => group.entries.length >= 3 && group.template)
    .sort((a, b) => (b.entries.length - a.entries.length) || (a.first.idx - b.first.idx))
  const repeatedLines = repeatGroups.reduce((sum, group) => sum + group.entries.length, 0)
  const keyCapNote = primary.size >= config.maxErrorLines && (errorCount + warnCount) > primary.size
    ? `；关键错误/警告达到保留上限 ${config.maxErrorLines} 条，其余由重复模式摘要或落盘原文覆盖`
    : ''

  const header = [
    '# 终端日志摘要（terminal-log）',
    `原始: ${rawLines.length} 行 / ${rawText.length} 字符；错误 ${errorCount} 条、警告 ${warnCount} 条；重复模式 ${repeatGroups.length} 组（命中 ${repeatedLines} 行）${hadAnsi ? '；显示时已去除 ANSI 颜色码' : ''}${keyCapNote}`,
    '说明: 优先保留错误/警告、邻近上下文与堆栈，保留首尾，重复模板折叠为计数；L 为原始行号，完整原文见落盘文件。',
  ]
  let remaining = budget - lineCost(header)
  if (remaining < 24) return null

  const evidenceBlock = evidence.length > 0
    ? ['## 错误 / 警告及上下文', ...evidence.map((idx) => {
        const tag = primary.has(idx)
          ? (entries[idx].severity === 'error' ? '[错误]' : '[警告]')
          : '[上下文]'
        return terminalDisplayLine(entries[idx], tag)
      })]
    : []
  const repeatBlock = repeatGroups.length > 0
    ? ['## 重复日志模式', ...repeatGroups.map((group) => {
        const label = group.severity === 'error' ? '[错误]' : group.severity === 'warn' ? '[警告]' : ''
        const first = group.first.idx + 1
        const last = group.entries[group.entries.length - 1].idx + 1
        const preview = oneLine(clipText(group.first.line.trim(), 160))
        return `  ${label}×${group.entries.length}（L${first}-L${last}）: ${preview}`
      })]
    : []
  const headBlock = headEntries.length > 0
    ? ['## 日志首部', ...headEntries.map((entry) => terminalDisplayLine(entry, ''))]
    : []
  const tailBlock = tailEntries.length > 0
    ? ['## 日志尾部', ...tailEntries.map((entry) => terminalDisplayLine(entry, ''))]
    : []

  const flow = budget - lineCost(header)
  const headReserve = Math.min(lineCost(headBlock), Math.floor(flow * 0.2))
  const tailReserve = Math.min(lineCost(tailBlock), Math.floor(flow * 0.18))
  const errBudget = Math.max(0, flow - headReserve - tailReserve)
  const errFit = fitLinesWithNote(evidenceBlock, errBudget, (n) => `  … 另有 ${n} 行错误/警告/上下文因预算未展示`)
  remaining = flow - errFit.used

  // 错误证据优先，其次尽量完整保留首尾，并为重复模式摘要预留基本预算。
  const tailFloor = Math.min(lineCost(tailBlock), Math.floor(remaining * 0.15))
  const repeatFloor = repeatBlock.length > 0 ? Math.min(lineCost(repeatBlock), Math.floor(remaining * 0.15)) : 0
  const headCap = Math.min(lineCost(headBlock), Math.max(0, remaining - tailFloor - repeatFloor))
  const headFit = fitLinesWithNote(headBlock, headCap, (n) => `  … 另有 ${n} 行首部内容因预算省略`)
  remaining -= headFit.used

  const tailCap = Math.min(lineCost(tailBlock), Math.max(0, remaining - repeatFloor))
  const tailFit = fitLinesWithNote(tailBlock, tailCap, (n) => `  … 另有 ${n} 行尾部内容因预算省略`)
  remaining -= tailFit.used

  const repeatFit = fitLinesWithNote(repeatBlock, Math.max(0, remaining), (n) => `  … 另有 ${n} 行重复模式说明因预算省略`)
  const lines = [...header]
  const append = (fit) => {
    lines.push(...fit.chosen)
    if (fit.note) lines.push(fit.note)
  }
  append(errFit)
  append(repeatFit)
  append(headFit)
  append(tailFit)
  const body = lines.join('\n')
  if (!body) return null
  const detail = `终端日志：${rawLines.length} 行，错误 ${errorCount} 条、警告 ${warnCount} 条，识别 ${repeatGroups.length} 组重复模式`
  return { body, detail }
}

// ---------------------------------------------------------------------------
// HTML：轻量容错解析 + 结构摘要 + 缩进 DOM 轮廓
// ---------------------------------------------------------------------------

const HTML_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr'])
const HTML_P_CLOSERS = new Set(['address', 'article', 'aside', 'blockquote', 'div', 'dl', 'fieldset', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul'])
const HTML_LANDMARK_TAGS = new Set(['header', 'nav', 'main', 'section', 'article', 'aside', 'footer', 'form', 'dialog', 'table'])
const HTML_CONTROL_TAGS = new Set(['input', 'select', 'textarea', 'button'])

function decodeHtmlEntities(value) {
  return String(value).replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (match, code) => {
    const lower = code.toLowerCase()
    if (lower === 'amp') return '&'
    if (lower === 'lt') return '<'
    if (lower === 'gt') return '>'
    if (lower === 'quot') return '"'
    if (lower === 'apos') return "'"
    if (lower === 'nbsp') return ' '
    if (lower.startsWith('#x')) {
      const cp = parseInt(lower.slice(2), 16)
      try {
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      } catch {
        return ''
      }
    }
    if (lower.startsWith('#')) {
      const cp = parseInt(lower.slice(1), 10)
      try {
        return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
      } catch {
        return ''
      }
    }
    return match
  })
}

function parseHtmlAttrs(raw) {
  const attrs = {}
  const re = /([^\s=\/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = re.exec(String(raw))) !== null) {
    const name = m[1].toLowerCase()
    if (!name || name === '/') continue
    const value = m[2] ?? m[3] ?? m[4] ?? ''
    if (!(name in attrs)) attrs[name] = decodeHtmlEntities(value)
  }
  return attrs
}

function htmlAutoClose(stack, tag) {
  const topTag = () => (stack.length > 1 ? stack[stack.length - 1].tag : '')
  if (tag === 'li') {
    while (topTag() === 'li') stack.pop()
  } else if (tag === 'option') {
    while (topTag() === 'option') stack.pop()
  } else if (tag === 'td' || tag === 'th') {
    while (topTag() === 'td' || topTag() === 'th') stack.pop()
  } else if (tag === 'tr') {
    while (topTag() === 'tr' || topTag() === 'td' || topTag() === 'th') stack.pop()
  }
  if (HTML_P_CLOSERS.has(tag) && topTag() === 'p') stack.pop()
}

function parseHtml(input) {
  const html = String(input)
  const root = { tag: '#document', attrs: {}, children: [] }
  const stack = [root]
  const n = html.length
  let i = 0
  const top = () => stack[stack.length - 1]
  const addText = (text) => {
    if (!text) return
    const parent = top()
    if (parent.tag === 'script' || parent.tag === 'style') return
    parent.children.push({ tag: '#text', text: decodeHtmlEntities(text) })
  }
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) {
      addText(html.slice(i))
      break
    }
    if (lt > i) addText(html.slice(i, lt))
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    if (html.startsWith('<![CDATA[', lt)) {
      const end = html.indexOf(']]>', lt + 9)
      if (end < 0) break
      addText(html.slice(lt + 9, end))
      i = end + 3
      continue
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt + 2)
      i = end < 0 ? n : end + 1
      continue
    }
    if (html[lt + 1] === '/') {
      const end = html.indexOf('>', lt + 2)
      if (end < 0) break
      const m = /^<\/([a-zA-Z][\w:-]*)/.exec(html.slice(lt, Math.min(end + 1, lt + 120)))
      if (m) {
        const name = m[1].toLowerCase()
        for (let k = stack.length - 1; k > 0; k -= 1) {
          if (stack[k].tag === name) {
            stack.length = k
            break
          }
        }
      }
      i = end + 1
      continue
    }
    let j = lt + 1
    let quote = null
    for (; j < n; j += 1) {
      const c = html[j]
      if (quote) {
        if (c === quote) quote = null
      } else if (c === '"' || c === "'") {
        quote = c
      } else if (c === '>') {
        break
      }
    }
    if (j >= n) {
      addText(html.slice(lt))
      break
    }
    const rawTag = html.slice(lt + 1, j)
    const m = /^([a-zA-Z][\w:-]*)/.exec(rawTag)
    if (!m) {
      addText('<')
      i = lt + 1
      continue
    }
    const tag = m[1].toLowerCase()
    const attrs = parseHtmlAttrs(rawTag.slice(m[0].length))
    const selfClose = /\/\s*$/.test(rawTag)
    htmlAutoClose(stack, tag)
    const node = { tag, attrs, children: [] }
    top().children.push(node)
    i = j + 1
    if ((tag === 'script' || tag === 'style') && !selfClose) {
      const closeRe = new RegExp(`</${tag}\\s*>`, 'i')
      const rest = html.slice(i)
      const cm = closeRe.exec(rest)
      i = cm ? i + cm.index + cm[0].length : n
      continue
    }
    if (!selfClose && !HTML_VOID_TAGS.has(tag)) stack.push(node)
  }
  return root
}

function isHtmlElement(node) {
  return Boolean(node) && node.tag !== '#text' && node.tag !== '#document'
}

function htmlElements(root) {
  const out = []
  const stack = []
  const pushChildren = (node) => {
    for (let i = node.children.length - 1; i >= 0; i -= 1) {
      const child = node.children[i]
      if (isHtmlElement(child)) stack.push(child)
    }
  }
  pushChildren(root)
  while (stack.length > 0) {
    const node = stack.pop()
    out.push(node)
    pushChildren(node)
  }
  return out
}

function htmlText(node, cap = 300) {
  let out = ''
  const stack = [node]
  while (stack.length > 0 && out.length < cap * 3) {
    const cur = stack.pop()
    if (cur.tag === '#text') out += cur.text
    else if (cur.tag !== 'script' && cur.tag !== 'style') {
      for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i])
    }
  }
  return clipText(out.replace(/\s+/g, ' ').trim(), cap)
}

function htmlDirectText(node, cap = 100) {
  let out = ''
  for (const child of node.children) if (child.tag === '#text') out += child.text
  return clipText(out.replace(/\s+/g, ' ').trim(), cap)
}

function clipAttr(value, max = 48) {
  return clipText(oneLine(String(value == null ? '' : value)).replace(/\s+/g, ' ').trim(), max)
}

function countElementDescendants(node, cap = 5000) {
  let count = 0
  const stack = []
  for (const child of node.children) if (isHtmlElement(child)) stack.push(child)
  while (stack.length > 0 && count < cap) {
    const cur = stack.pop()
    count += 1
    for (const child of cur.children) if (isHtmlElement(child)) stack.push(child)
  }
  return count
}

function htmlOutlineLabel(el) {
  const tag = el.tag
  if (tag === 'script') return el.attrs.src ? `script src="${clipAttr(el.attrs.src, 70)}"` : 'script (内联)'
  if (tag === 'style') return 'style (内联)'
  let label = tag
  if (el.attrs.id) label += `#${clipAttr(el.attrs.id, 24)}`
  if (el.attrs.class) {
    const classes = el.attrs.class.trim().split(/\s+/).filter(Boolean).slice(0, 2)
    if (classes.length > 0) label += `.${classes.map((c) => clipAttr(c, 18)).join('.')}`
  }
  // 具体属性由标题/表单/脚本/图片/链接摘要保留；轮廓只带 id/class 与少量文本，避免重复占用预算
  if (['title', 'h1', 'h2', 'h3', 'h4', 'a', 'button', 'option', 'label', 'th', 'legend', 'caption'].includes(tag)) {
    const text = htmlDirectText(el, 40)
    if (text) label += ` "${clipText(text, 36)}"`
  } else if (tag === 'img') {
    if (el.attrs.alt) label += ` alt="${clipAttr(el.attrs.alt, 28)}"`
    if (el.attrs.src) label += ` src="${clipAttr(el.attrs.src, 40)}"`
  } else if (tag === 'form') {
    if (el.attrs.name) label += ` name="${clipAttr(el.attrs.name, 28)}"`
  }
  return label
}

function buildHtmlOutline(root) {
  const lines = []
  let skippedByLineCap = 0
  const emitChildren = (parent, depth, indent) => {
    const elems = parent.children.filter(isHtmlElement)
    const counts = new Map()
    const omitted = new Map()
    const order = []
    for (const el of elems) {
      const tag = el.tag
      if (!counts.has(tag)) order.push(tag)
      const next = (counts.get(tag) || 0) + 1
      counts.set(tag, next)
      if (next > HTML_MAX_REPEAT) {
        omitted.set(tag, (omitted.get(tag) || 0) + 1)
        continue
      }
      if (lines.length >= HTML_MAX_OUTLINE_LINES) {
        skippedByLineCap += 1
        continue
      }
      lines.push(`${indent}${htmlOutlineLabel(el)}`)
      if (depth < HTML_MAX_DEPTH) {
        emitChildren(el, depth + 1, `${indent}  `)
      } else {
        const hidden = countElementDescendants(el)
        if (hidden > 0) {
          if (lines.length < HTML_MAX_OUTLINE_LINES + 20) lines.push(`${indent}  … 省略 ${hidden} 个更深层节点（超过深度 ${HTML_MAX_DEPTH}）`)
          else skippedByLineCap += hidden
        }
      }
    }
    for (const tag of order) {
      const count = omitted.get(tag) || 0
      if (count > 0 && lines.length < HTML_MAX_OUTLINE_LINES + 30) {
        lines.push(`${indent}… 省略 ${count} 个重复的 <${tag}> 兄弟`)
      } else if (count > 0) {
        skippedByLineCap += count
      }
    }
  }
  emitChildren(root, 0, '')
  if (skippedByLineCap > 0) lines.push(`… 轮廓行数达到上限，省略 ${skippedByLineCap} 个节点`)
  return lines
}

function buildHtmlFormLines(forms, maxForms, maxControls) {
  const lines = [`表单（共 ${forms.length} 个）:`]
  if (forms.length === 0) {
    lines.push('  （无 form 元素）')
    return lines
  }
  const shownForms = forms.slice(0, maxForms)
  for (const form of shownForms) {
    const attrs = form.attrs
    let head = `  form name="${clipAttr(attrs.name == null ? '(无)' : attrs.name, 44)}" action="${clipAttr(attrs.action == null ? '(无)' : attrs.action, 70)}"`
    if (attrs.method) head += ` method="${clipAttr(attrs.method, 12)}"`
    if (attrs.id) head += ` id="${clipAttr(attrs.id, 30)}"`
    lines.push(head)
    const controls = []
    const stack = [...form.children].reverse()
    while (stack.length > 0) {
      const node = stack.pop()
      if (node.tag === '#text') continue
      if (HTML_CONTROL_TAGS.has(node.tag)) controls.push(node)
      for (let k = node.children.length - 1; k >= 0; k -= 1) stack.push(node.children[k])
    }
    const shownControls = controls.slice(0, maxControls)
    for (const control of shownControls) {
      const name = control.attrs.name == null ? '(无)' : control.attrs.name
      let type = control.attrs.type
      if (!type) type = control.tag === 'input' ? 'text' : control.tag === 'button' ? 'submit' : control.tag
      let line = `    ${control.tag} name="${clipAttr(name, 36)}" type="${clipAttr(type, 20)}"`
      if (control.tag === 'button') {
        const text = htmlText(control, 28)
        if (text) line += ` "${text}"`
      }
      lines.push(line)
    }
    if (controls.length > shownControls.length) lines.push(`    … 另有 ${controls.length - shownControls.length} 个控件因摘要上限省略`)
  }
  if (forms.length > shownForms.length) lines.push(`  … 另有 ${forms.length - shownForms.length} 个表单因摘要上限省略`)
  return lines
}

function buildHtmlResourceLines(elements, maxScripts, maxStyles) {
  const scripts = elements.filter((el) => el.tag === 'script')
  const styleTags = elements.filter((el) => el.tag === 'style')
  const stylesheets = elements.filter((el) => el.tag === 'link' && /\bstylesheet\b/i.test(el.attrs.rel || ''))
  const lines = [`脚本与样式（script ${scripts.length} 个，style ${styleTags.length} 个，stylesheet 链接 ${stylesheets.length} 个）:`]
  if (scripts.length === 0 && styleTags.length === 0 && stylesheets.length === 0) {
    lines.push('  （无 script/style/stylesheet 链接）')
    return lines
  }
  let shownScripts = 0
  for (const script of scripts) {
    if (shownScripts >= maxScripts) break
    if (script.attrs.src) {
      lines.push(`  script src="${clipAttr(script.attrs.src, 86)}"${script.attrs.type ? ` type="${clipAttr(script.attrs.type, 24)}"` : ''}`)
    } else {
      lines.push('  script (内联，内容已忽略)')
    }
    shownScripts += 1
  }
  if (scripts.length > shownScripts) lines.push(`  … 另有 ${scripts.length - shownScripts} 个 script 标签`)
  let shownStyles = 0
  for (const link of stylesheets) {
    if (shownStyles >= maxStyles) break
    lines.push(`  link rel="stylesheet" href="${clipAttr(link.attrs.href == null ? '(无 href)' : link.attrs.href, 86)}"`)
    shownStyles += 1
  }
  for (const style of styleTags) {
    if (shownStyles >= maxStyles) break
    lines.push('  style (内联，内容已忽略)')
    shownStyles += 1
  }
  const styleTotal = stylesheets.length + styleTags.length
  if (styleTotal > shownStyles) lines.push(`  … 另有 ${styleTotal - shownStyles} 个样式标签/链接`)
  return lines
}

function foldHtml(rawText, budget) {
  let root
  try {
    root = parseHtml(rawText)
  } catch {
    return null
  }
  const elements = htmlElements(root)
  if (elements.length === 0) return null
  const titleEl = elements.find((el) => el.tag === 'title')
  const title = titleEl ? htmlText(titleEl, 110) : ''
  const headings = elements
    .filter((el) => /^h[1-4]$/.test(el.tag))
    .map((el) => ({ tag: el.tag, text: htmlText(el, 88) }))
    .filter((item) => item.text)
  const landmarks = elements.filter((el) => HTML_LANDMARK_TAGS.has(el.tag))
  const forms = elements.filter((el) => el.tag === 'form')
  const images = elements.filter((el) => el.tag === 'img')
  const links = elements.filter((el) => el.tag === 'a' && (el.attrs.href || htmlText(el, 1)))
  const scripts = elements.filter((el) => el.tag === 'script')
  const styleTags = elements.filter((el) => el.tag === 'style')
  const stylesheets = elements.filter((el) => el.tag === 'link' && /\bstylesheet\b/i.test(el.attrs.rel || ''))

  const headingLine = headings.length > 0
    ? `标题（h1–h4，共 ${headings.length} 个）: ${headings.slice(0, 12).map((item) => `${item.tag} "${item.text}"`).join(' | ')}${headings.length > 12 ? ` | … 另有 ${headings.length - 12} 个` : ''}`
    : ''
  const landmarkLine = landmarks.length > 0
    ? `地标（共 ${landmarks.length} 个）: ${landmarks.slice(0, 16).map((el) => htmlLandmarkSummary(el)).join(', ')}${landmarks.length > 16 ? `, … 另有 ${landmarks.length - 16} 个` : ''}`
    : ''
  const imageLine = images.length > 0
    ? `图片（共 ${images.length} 个）: ${images.slice(0, 8).map((el) => `img alt="${clipAttr(el.attrs.alt == null ? '(无)' : el.attrs.alt, 44)}" src="${clipAttr(el.attrs.src == null ? '(无)' : el.attrs.src, 78)}"`).join('; ')}${images.length > 8 ? `; … 另有 ${images.length - 8} 张` : ''}`
    : ''
  const linkLine = links.length > 0
    ? `链接（显示前 ${Math.min(links.length, 12)} 个，共 ${links.length} 个）: ${links.slice(0, 12).map((el) => `"${clipText(htmlText(el, 42) || '(无文本)', 42)}" -> ${clipAttr(el.attrs.href == null ? '(无 href)' : el.attrs.href, 84)}`).join('; ')}${links.length > 12 ? `; … 另有 ${links.length - 12} 个` : ''}`
    : ''

  const scales = [
    { forms: 8, controls: 12, scripts: 12, styles: 8 },
    { forms: 4, controls: 6, scripts: 6, styles: 4 },
    { forms: 2, controls: 3, scripts: 3, styles: 2 },
  ]
  let core = []
  for (const scale of scales) {
    const candidate = [`title: ${title || '(无)'}`]
    candidate.push(...buildHtmlFormLines(forms, scale.forms, scale.controls))
    candidate.push(...buildHtmlResourceLines(elements, scale.scripts, scale.styles))
    core = candidate
    if (lineCost(candidate) <= Math.max(160, Math.floor(budget * 0.62))) break
  }
  const optionalLines = [headingLine, landmarkLine, imageLine, linkLine].filter(Boolean).map((line) => clipText(line, 900))

  let outlineLines = []
  try {
    outlineLines = buildHtmlOutline(root)
  } catch {
    outlineLines = []
  }
  const outlineTitle = `DOM 轮廓（深度上限 ${HTML_MAX_DEPTH}，同类兄弟上限 ${HTML_MAX_REPEAT}）:`
  const current = [...core]
  const usedCore = lineCost(current)
  const rem = Math.max(0, budget - usedCore)
  const outlineAllCost = outlineLines.length > 0 ? lineCost([outlineTitle, ...outlineLines]) : 0
  const outlineReserve = outlineAllCost > 0 ? Math.min(outlineAllCost, Math.max(220, Math.floor(rem * 0.55))) : 0
  let optionalBudget = Math.max(0, rem - outlineReserve)
  for (const line of optionalLines) {
    const cost = line.length + 1
    if (cost <= optionalBudget) {
      current.push(line)
      optionalBudget -= cost
      continue
    }
    if (optionalBudget >= 40) {
      current.push(clipText(line, optionalBudget - 1))
      optionalBudget = 0
    }
  }
  const outlineAvail = budget - lineCost(current)
  let outlineShown = 0
  if (outlineLines.length > 0 && outlineAvail > outlineTitle.length + 24) {
    current.push(outlineTitle)
    const fit = fitLinesWithNote(outlineLines, Math.max(0, budget - lineCost(current) - 1), (n) => `  … 轮廓因预算省略 ${n} 行`)
    current.push(...fit.chosen)
    if (fit.note) current.push(fit.note)
    outlineShown = fit.chosen.length
  }
  while (lineCost(current) > budget && current.length > core.length) current.pop()
  let body = current.join('\n')
  if (lineCost(current) > budget) body = clipText(body, budget)
  const detail = `HTML：title ${title ? '有' : '无'}；表单 ${forms.length} 个；script ${scripts.length} 个；style ${styleTags.length} 个，stylesheet ${stylesheets.length} 个；DOM 轮廓 ${outlineShown} 行`
  return { body, detail }
}

function htmlLandmarkSummary(el) {
  let label = el.tag
  if (el.attrs.id) label += `#${clipAttr(el.attrs.id, 24)}`
  if (el.attrs.class) {
    const cls = el.attrs.class.trim().split(/\s+/).filter(Boolean).slice(0, 2)
    if (cls.length > 0) label += `.${cls.map((c) => clipAttr(c, 18)).join('.')}`
  }
  if (el.tag === 'form') {
    if (el.attrs.name) label += ` name="${clipAttr(el.attrs.name, 30)}"`
    if (el.attrs.action) label += ` action="${clipAttr(el.attrs.action, 44)}"`
  }
  if (el.attrs['aria-label']) label += ` aria-label="${clipAttr(el.attrs['aria-label'], 32)}"`
  return clipText(label, 110)
}

// ---------------------------------------------------------------------------
// source：导入 / 顶层声明签名 / 相关代码线索
// ---------------------------------------------------------------------------

const SOURCE_DECL_RE = /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:default\s+)?(?:(?:async|abstract|public|private|protected|internal|static|final|sealed|readonly|override|virtual|extern|unsafe|synchronized|native|inline)\s+)*(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|const|unsafe)\s+)?(?:function\*?|class|interface|type|enum|struct|trait|impl|fn|def|func|module|namespace|record|object|macro_rules!?|const|let|var|static|typedef|package|mod)\b/
const SOURCE_CONTROL_RE = /^(?:if|for|while|switch|catch|return|else|do|try|new|throw|await|yield|case|sizeof|typeof|delete)\b/
const SOURCE_CLUE_KEYWORD_RE = /\b(?:TODO|FIXME|HACK|XXX|BUG|ERRORS?|WARN(?:ING)?S?|DEPRECATED|PANIC)\b|throw\s+new\b|console\.(?:error|warn)\s*\(|\braise\s+[A-Za-z_]\w*|\bpanic!\s*\(|\bexport\s+default\b/i
const SOURCE_KEY_CONST_RE = /^\s*(?:export\s+)?(?:(?:const|final|static|readonly)\s+)?[A-Z][A-Z0-9_]{2,}\s*(?::[^=\n]+)?=\s*[^=]/

function scanSourceBraces(line, state) {
  let opens = 0
  let closes = 0
  if (line.trimStart().startsWith('#')) return { opens, closes }
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]
    const next = line[i + 1]
    if (state.block) {
      if (c === '*' && next === '/') {
        state.block = false
        i += 1
      }
      continue
    }
    if (state.template) {
      if (c === '\\') {
        i += 1
        continue
      }
      if (c === '`') state.template = false
      continue
    }
    if (state.str) {
      if (c === '\\') {
        i += 1
        continue
      }
      if (c === state.str) state.str = null
      continue
    }
    if (c === '/' && next === '/') break
    if (c === '/' && next === '*') {
      state.block = true
      i += 1
      continue
    }
    if (c === '#') break
    if (c === '"' || c === "'" || c === '`') {
      if (c === '`') state.template = true
      else state.str = c
      continue
    }
    if (c === '{') opens += 1
    else if (c === '}') closes += 1
  }
  return { opens, closes }
}

function looksLikeCFunction(trimmed) {
  if (SOURCE_CONTROL_RE.test(trimmed)) return false
  if (/^(?:export|import|return|throw|await|yield|const|let|var)\b/.test(trimmed)) return false
  const parenIdx = trimmed.indexOf('(')
  if (parenIdx < 0) return false
  if (trimmed.slice(0, parenIdx).includes('=') && !/operator\s*=/.test(trimmed)) return false
  const m = /^(?:[\w:<>,.*&~[\]]+\s+)+([A-Za-z_$~][\w$:~]*)\s*\([^;{}]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:throws\s+[\w.,\s]+)?\{?\s*$/.exec(trimmed)
  if (!m) return false
  if (SOURCE_CONTROL_RE.test(m[1])) return false
  return true
}

function collectSourceImports(lines) {
  const imports = []
  const skip = new Set()
  for (let i = 0; i < lines.length; i += 1) {
    if (skip.has(i)) continue
    const raw = lines[i]
    const t = raw.trim()
    if (!t) continue
    if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')) continue
    let isImport = false
    if (/^#\s*(?:include|import)\b/.test(t)) isImport = true
    else if (/^import\b/.test(t)) isImport = true
    else if (/^export\b/.test(t) && /\bfrom\s+['"]/.test(t)) isImport = true
    else if (/^from\s+[\w.]+\s+import\b/.test(t)) isImport = true
    else if (/^using\s+(?!\()[\w.:<>, ]+;/.test(t) || /^using\s+namespace\b/.test(t)) isImport = true
    else if (/^use\s+[\w:]+(?:\s+as\s+\w+)?\s*(?:;|\{|::\{)/.test(t)) isImport = true
    else if (/^(?:const|let|var)\s+[^=]+=\s*require\s*\(/.test(t)) isImport = true
    else if (/^require\s*\(/.test(t)) isImport = true
    if (!isImport) continue
    let stmt = t
    let j = i
    while (j + 1 < lines.length && j - i < 6) {
      const openParen = countChar(stmt, '(') > countChar(stmt, ')')
      const openBrace = countChar(stmt, '{') > countChar(stmt, '}')
      const openBracket = countChar(stmt, '[') > countChar(stmt, ']')
      let needMore = openParen || openBrace || openBracket
      if (!needMore && /^import\b/.test(stmt) && !/\bfrom\b/.test(stmt) && !/^import\s+['"]/.test(stmt) && !/;\s*$/.test(stmt)) {
        needMore = true
      }
      if (!needMore) break
      const next = lines[j + 1].trim()
      if (!next) break
      j += 1
      stmt += ` ${next}`
      skip.add(j)
    }
    stmt = stmt.replace(/\s+/g, ' ').trim()
    imports.push({ line: i + 1, text: stmt })
  }
  return imports
}

function buildSourceSignature(lines, idx, firstTrimmed, maxLen) {
  let sig = firstTrimmed
  let j = idx
  while (j + 1 < lines.length && j - idx < 4 && sig.length < maxLen + 40) {
    const next = lines[j + 1].trim()
    if (!next || next.startsWith('//') || next.startsWith('/*') || next.startsWith('*') || next.startsWith('#')) break
    const parenOpen = countChar(sig, '(') > countChar(sig, ')')
    const bracketOpen = countChar(sig, '[') > countChar(sig, ']')
    const tailNeeds = /(?:[,=(\[]|\b(?:extends|implements|throws|as|where))$/.test(sig) || /=>\s*$/.test(sig)
    const closedParenFn =
      /\)\s*(?:const\s*)?$/.test(sig) &&
      !/[;{}]/.test(sig) &&
      /\(/.test(sig) &&
      (/\b(?:function|def|fn|func)\b/.test(sig) || looksLikeCFunction(sig))
    if (!(parenOpen || bracketOpen || tailNeeds || closedParenFn)) break
    sig += ` ${next}`
    j += 1
  }
  return sig.replace(/\s+/g, ' ').trim()
}

function collectSourceDeclarations(lines, maxLen) {
  const decls = []
  const state = { block: false, str: null, template: false }
  let depth = 0
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const t = raw.trim()
    const indent = raw.length - raw.trimStart().length
    const inCommentOrString = state.block || state.template || Boolean(state.str)
    if (!inCommentOrString && indent === 0 && depth === 0 && t) {
      if (t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('#')) {
        // 注释/预处理行不作为声明
      } else {
        let keywordDecl = SOURCE_DECL_RE.test(t)
        if (keywordDecl && /^(?:declare\s+)?(?:const|let|var)\b/.test(t)) {
          const rest = t.replace(/^(?:declare\s+)?(?:const|let|var)\s+/, '')
          const upperConst = /^[A-Z][A-Z0-9_]*\b/.test(rest)
          const functionLike = /=>|\bfunction\b|\bclass\b/.test(t)
          if (!upperConst && !functionLike) keywordDecl = false
        }
        const cFunction = !keywordDecl && looksLikeCFunction(t)
        const exportDefault = !keywordDecl && !cFunction && /^export\s+default\b/.test(t)
        if (keywordDecl || cFunction || exportDefault) {
          const sig = clipText(buildSourceSignature(lines, i, t, maxLen), maxLen)
          decls.push({ line: i + 1, text: sig })
        }
      }
    }
    const scan = scanSourceBraces(raw, state)
    depth += scan.opens - scan.closes
    if (depth < 0) depth = 0
  }
  return decls
}

function isSourceClue(line) {
  if (!line || !line.trim()) return false
  if (SOURCE_CLUE_KEYWORD_RE.test(line)) return true
  if (SOURCE_KEY_CONST_RE.test(line)) return true
  return false
}

function collectSourceClues(lines, maxErrorLines, clipLen) {
  const hits = []
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].length > 4000) continue
    if (isSourceClue(lines[i])) hits.push(i)
  }
  const hitTotal = hits.length
  if (hitTotal === 0) return { hitTotal: 0, lines: [], displayedHits: 0 }
  const maxHits = Math.min(28, Math.max(8, maxErrorLines))
  const usedHits = hits.slice(0, maxHits)
  const usedSet = new Set(usedHits)
  const regions = []
  for (const idx of usedHits) {
    const start = Math.max(0, idx - 1)
    const end = Math.min(lines.length - 1, idx + 1)
    const last = regions[regions.length - 1]
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end)
    else regions.push({ start, end })
  }
  const candidates = []
  for (const region of regions) {
    if (candidates.length > 0) candidates.push('  --')
    for (let i = region.start; i <= region.end; i += 1) {
      const text = lines[i].replace(/\s+/g, ' ').trim()
      if (!text) continue
      const marker = usedSet.has(i) ? '*' : ' '
      candidates.push(`  ${marker} L${i + 1}: ${clipText(text, clipLen)}`)
    }
  }
  const out = []
  let omittedByCap = 0
  if (candidates.length > maxErrorLines) {
    // 至少留有说明行
    const keep = Math.max(1, maxErrorLines - 1)
    out.push(...candidates.slice(0, keep))
    omittedByCap = candidates.length - keep
  } else {
    out.push(...candidates)
  }
  if (omittedByCap > 0) out.push(`  … 另有 ${omittedByCap} 行线索受 maxErrorLines=${maxErrorLines} 限制省略`)
  if (hitTotal > usedHits.length) out.push(`  … 另有 ${hitTotal - usedHits.length} 处线索命中因上限省略`)
  return { hitTotal, lines: out, displayedHits: usedHits.length }
}

/**
 * 源码预览的“关键代码片段”：优先保留文件头尾的真实代码行（带行号），
 * 让模型在预览里就能看到实现，而不是只有导入/声明大纲。
 */
function buildSourceExcerpt(lines, totalLines, budget, lineCap) {
  if (totalLines <= 0 || budget <= 0) return []
  const fmt = (i) => `  L${i + 1}: ${clipText(lines[i].replace(/\s+$/, ''), lineCap)}`
  const all = []
  for (let i = 0; i < totalLines; i += 1) all.push(fmt(i))
  if (lineCost(all) <= budget) return all
  const sep = '  …（中间省略）…'
  const avail = Math.max(0, budget - lineCost([sep]))
  const head = []
  let used = 0
  const headLimit = Math.floor(avail * 0.6)
  for (let i = 0; i < totalLines; i += 1) {
    const cost = all[i].length + 1
    if (used + cost > headLimit) break
    head.push(all[i])
    used += cost
  }
  const tail = []
  for (let i = totalLines - 1; i >= head.length; i -= 1) {
    const cost = all[i].length + 1
    if (used + cost > avail) break
    tail.unshift(all[i])
    used += cost
  }
  const omitted = totalLines - head.length - tail.length
  if (omitted <= 0) return [...head, ...tail]
  return [...head, `  …（中间省略 ${omitted} 行）…`, ...tail]
}

function foldSource(rawText, budget, maxErrorLines) {
  const text = String(rawText).replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const totalLines = lines.length > 0 && lines[lines.length - 1] === '' ? lines.length - 1 : lines.length
  const sigCap = Math.min(180, Math.max(90, Math.floor(budget * 0.14)))
  const impCap = Math.min(180, Math.max(80, Math.floor(budget * 0.12)))
  const clueCap = Math.min(180, Math.max(80, Math.floor(budget * 0.13)))
  const excerptTitle = '## 关键代码片段（头尾原文）'
  const excerptCap = Math.min(200, Math.max(80, Math.floor(budget * 0.12)))
  // 预算过紧时（<1600 字符）仍以大纲为主；正常入站预览（约 3000 字符）与折叠预算下保留真实代码。
  const excerptLines = budget >= 1600
    ? buildSourceExcerpt(lines, totalLines, Math.max(0, Math.floor(budget * 0.45) - lineCost([excerptTitle])), excerptCap)
    : []
  const hasExcerpt = excerptLines.length > 0
  const imports = collectSourceImports(lines)
  const decls = collectSourceDeclarations(lines, sigCap)
  const clues = collectSourceClues(lines, maxErrorLines, clueCap)
  const header = `# Source 结构摘要（共 ${totalLines} 行）`
  const impTitle = `## 导入（${imports.length} 条）`
  const declTitle = `## 声明签名（${decls.length} 个）`
  const clueTitle = `## 相关代码/异常线索（${clues.hitTotal} 处）`
  const impLines = imports.map((it) => `  L${it.line}: ${clipText(it.text, impCap)}`)
  const declLines = decls.map((it) => `  L${it.line}: ${it.text}`)
  const clueLines = clues.lines
  const impEmpty = '  （未检测到导入语句）'
  const declEmpty = '  （未检测到顶层声明签名）'
  const clueEmpty = '  （未发现 TODO/FIXME/错误/警告/export default/关键常量等线索）'
  const fixed = hasExcerpt ? [header, excerptTitle, impTitle, declTitle, clueTitle] : [header, impTitle, declTitle, clueTitle]
  let remaining = budget - lineCost(fixed) - (hasExcerpt ? lineCost(excerptLines) : 0)
  if (remaining < 0) remaining = 0
  const clueAllCost = clueLines.length > 0 ? lineCost(clueLines) : lineCost([clueEmpty])
  const clueReserve = clueLines.length > 0 ? Math.min(clueAllCost, Math.max(50, Math.floor(remaining * 0.22))) : 0
  const flexible = Math.max(0, remaining - clueReserve)

  let impOmitted = 0
  let impOut
  if (imports.length === 0) {
    impOut = [impEmpty]
  } else {
    const importCost = lineCost(impLines)
    const importBudget = Math.min(importCost, Math.floor(flexible * 0.45))
    const fit = fitLinesWithNote(impLines, importBudget, (n) => `  … 另有 ${n} 条导入因预算省略`)
    impOut = [...fit.chosen]
    if (fit.note) impOut.push(fit.note)
    impOmitted = fit.omitted
  }
  const impCostUsed = lineCost(impOut)
  const declBudget = Math.max(0, flexible - impCostUsed)
  let declOmitted = 0
  let declOut
  if (decls.length === 0) {
    declOut = [declEmpty]
  } else {
    const fit = fitLinesWithNote(declLines, declBudget, (n) => `  … 另有 ${n} 个声明因预算省略`)
    declOut = [...fit.chosen]
    if (fit.note) declOut.push(fit.note)
    declOmitted = fit.omitted
  }
  const usedBeforeClues = lineCost([header, impTitle, ...impOut, declTitle, ...declOut, clueTitle])
  const clueBudget = Math.max(0, budget - usedBeforeClues)
  let clueOut
  let clueShown = 0
  if (clueLines.length === 0) {
    clueOut = [clueEmpty]
  } else {
    const fit = fitLinesWithNote(clueLines, clueBudget, (n) => `  … 另有 ${n} 行线索因预算省略`)
    clueOut = [...fit.chosen]
    if (fit.note) clueOut.push(fit.note)
    clueShown = fit.chosen.length
  }
  const body = [header, ...(hasExcerpt ? [excerptTitle, ...excerptLines] : []), impTitle, ...impOut, declTitle, ...declOut, clueTitle, ...clueOut].join('\n')
  const detail = `Source：代码 ${excerptLines.length} 行、导入 ${imports.length - impOmitted}/${imports.length}、声明 ${decls.length - declOmitted}/${decls.length}、线索 ${clues.hitTotal} 处（显示 ${clueShown} 行）`
  return { body, detail }
}
