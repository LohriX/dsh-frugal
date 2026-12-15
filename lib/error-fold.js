/**
 * 失败工具结果（result.isError === true）的安全折叠。
 * 不随便丢掉错误：保留错误摘要、关键堆栈、重复错误引用和尾部汇总，
 * 全文仍由上层落盘，模型可凭路径按行读回。
 */

const ERROR_RE = /\b(?:error|errors|err|failed|failure|fatal|panic|exception|denied|refused|timeout|timed out|warn|warning|traceback|assertion|segfault|killed|unhandled|uncaught|critical|abort(?:ed)?)\b|失败|错误|异常|超时|拒绝|中断|报错|崩溃|未捕获/i
const STACK_START_RE = /^\s*(?:at\s+\S|File\s+".+",\s+line\s+\d+|Traceback\s+\(most recent call last\)|Caused by:|caused by:|Thrown at:|goroutine\s+\d+|panic:|thread\s+'[^']+'\s+panicked)/i
const FRAME_RE = /^\s*(?:at\s+|File\s+".+",\s+line\s+\d+|\.\.\.\s+\d+\s+(?:more|common frames omitted)|[A-Za-z_$][\w.$<>]*\([^)]*\)\s+(?:at\s+)?|[^\s]+\.[A-Za-z]+:\d+\b)/i
const INTERNAL_FRAME_RE = /(?:node_modules|node:internal|site-packages|dist-packages|vendor[\\/]|runtime[\\/]|[\\/]internal[\\/]|^\s*at\s+(?:async\s+)?(?:Promise\.|process\.|Module\.|new Promise))/i

function clip(line, max = 900) {
  if (line.length <= max) return line
  return `${line.slice(0, max - 1)}…`
}

function normalizePattern(line) {
  return line
    .replace(/^\s*(?:\[[^\]]*\]\s*)?(?:\d{4}[-/]\d{2}[-/]\d{2}[T\s]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\s*)?/, '')
    .replace(/\b(?:0x)?[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f-]{20,}\b/gi, '<uuid>')
    .replace(/\b\d+(?:\.\d+)?\b/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 260)
}

function isFrameLine(line) {
  return STACK_START_RE.test(line) || FRAME_RE.test(line)
}

/**
 * @param {string} text original error output
 * @param {object} folding effective folding config
 * @param {(info:{removed:number,omitted:number,errors:number})=>string} markerFor
 * @returns {{text:string,removed:number,errors:number}|null}
 */
export function foldErrorText(text, folding, markerFor) {
  const threshold = Math.max(200, Number(folding?.maxToolChars) || 0)
  if (typeof text !== 'string' || text.length <= threshold) return null
  const lines = text.split('\n')
  if (lines.length < 8) return null

  const headN = Math.min(lines.length, Math.max(12, Math.min(40, Number(folding.headLines) || 40)))
  const tailN = Math.min(lines.length - headN, Math.max(8, Math.min(30, Number(folding.tailLines) || 16)))
  const tailStart = lines.length - tailN
  const middleStart = headN
  const middleEnd = tailStart

  // 1) 错误摘要：收集中间的错误行，按归一化模式识别重复。
  const groups = new Map()
  for (let i = middleStart; i < middleEnd; i += 1) {
    const line = lines[i]
    if (!ERROR_RE.test(line) || isFrameLine(line)) continue
    const key = normalizePattern(line)
    if (!key) continue
    let group = groups.get(key)
    if (!group) {
      group = { key, first: i, count: 0, lines: [] }
      groups.set(key, group)
    }
    group.count += 1
    if (group.lines.length < 2) group.lines.push(i)
  }

  // 2) 堆栈：保留每个错误附近的关键帧；应用代码帧优先，内部帧只留头尾。
  const stackBlocks = []
  const seenStacks = new Set()
  for (const group of groups.values()) {
    let i = group.first + 1
    const frames = []
    while (i < middleEnd && frames.length < 24) {
      const line = lines[i]
      if (!line.trim()) {
        if (frames.length > 0) break
        i += 1
        continue
      }
      if (isFrameLine(line) || (frames.length > 0 && /^\s{2,}\S/.test(line) && !ERROR_RE.test(line))) {
        frames.push({ line, index: i })
        i += 1
        continue
      }
      break
    }
    if (frames.length === 0) continue
    const app = frames.filter((f) => !INTERNAL_FRAME_RE.test(f.line))
    const internal = frames.filter((f) => INTERNAL_FRAME_RE.test(f.line))
    const picked = app.length > 0 ? [...app.slice(0, 10), ...internal.slice(0, 2)] : [...internal.slice(0, 3), ...internal.slice(-2)]
    const sig = picked.map((f) => normalizePattern(f.line)).join('|')
    if (seenStacks.has(sig)) continue
    seenStacks.add(sig)
    stackBlocks.push({ group, frames: picked, total: frames.length })
  }

  // 3) 组装预算内正文：头 + 错误证据/堆栈/重复引用 + 尾。
  const maxUnique = Math.max(8, Math.min(80, Number(folding.maxErrorLines) || 40))
  const selectedGroups = [...groups.values()]
    .sort((a, b) => b.count - a.count || a.first - b.first)
    .slice(0, maxUnique)
  selectedGroups.sort((a, b) => a.first - b.first)

  const maxLine = Math.max(240, Math.min(1000, Math.floor(threshold / 24)))
  const build = (headTake, tailTake, stackLimit, lineLimit) => {
    const out = []
    const tailSliceStart = lines.length - tailTake
    const head = lines.slice(0, headTake).map((l) => clip(l, lineLimit))
    out.push(...head)
    if (selectedGroups.length > 0) {
      out.push(`\n[... dsh-frugal 错误摘要：中间共 ${selectedGroups.reduce((n, g) => n + g.count, 0)} 条错误/警告，${selectedGroups.length} 类；完整堆栈与原文在落盘文件 ...]`)
      const referenced = new Set()
      for (const block of stackBlocks.slice(0, stackLimit)) {
        const g = block.group
        // 同一行已有头部/尾部内容时不重复。
        if (g.first < headTake || g.first >= tailSliceStart) continue
        referenced.add(g.key)
        out.push(`[第 ${g.first + 1} 行] ${clip(lines[g.first], lineLimit)}`)
        for (const frame of block.frames) out.push(`  ${clip(frame.line, lineLimit)}`)
        if (block.total > block.frames.length) out.push(`  [... 该堆栈仅保留 ${block.frames.length}/${block.total} 个关键帧 ...]`)
        if (g.count > 1) out.push(`  [... 重复错误：此模式在日志中出现 ${g.count} 次；其余 ${g.count - 1} 次引用首次完整错误，原文见落盘文件 ...]`)
      }
      for (const g of selectedGroups) {
        if (referenced.has(g.key)) continue
        if (g.first < headTake || g.first >= tailSliceStart) continue
        out.push(`[第 ${g.first + 1} 行] ${clip(lines[g.first], lineLimit)}`)
        if (g.count > 1) out.push(`  [... 重复错误：此模式共出现 ${g.count} 次，已合并 ...]`)
      }
      if (stackBlocks.length > stackLimit) out.push(`[... 另有 ${stackBlocks.length - stackLimit} 个错误堆栈未展开，见落盘文件 ...]`)
    } else {
      // 没有关键词命中但 isError=true：错误摘要可能是不含关键词的一句话，保留首尾和中间少量采样。
      const sample = 6
      const step = Math.max(1, Math.floor((middleEnd - middleStart) / (sample + 1)))
      out.push('\n[... dsh-frugal 错误日志未匹配到常见关键词，保留首尾与中间采样；完整原文在落盘文件 ...]')
      for (let k = 1; k <= sample; k += 1) {
        const idx = middleStart + step * k
        if (idx >= middleEnd) break
        if (lines[idx]?.trim()) out.push(`[第 ${idx + 1} 行] ${clip(lines[idx], lineLimit)}`)
      }
    }
    out.push('')
    out.push(...lines.slice(tailSliceStart).map((l) => clip(l, lineLimit)))
    return out.join('\n')
  }

  let stackLimit = stackBlocks.length > 0 ? Math.min(stackBlocks.length, Math.max(1, Math.floor(maxUnique / 2))) : 0
  let headTake = headN
  let tailTake = tailN
  let lineLimit = maxLine
  let body = build(headTake, tailTake, stackLimit, lineLimit)
  // 预算不够时先裁行宽，再裁头尾行数，最后才减少堆栈块；至少保留首个
  // 应用的错误堆栈，避免头尾把关键证据挤掉。
  for (let guard = 0; guard < 24 && body.length + 360 > threshold; guard += 1) {
    if (lineLimit > 140) lineLimit = Math.max(140, lineLimit - 50)
    else if (headTake > 4) headTake = Math.max(4, Math.floor(headTake * 0.8))
    else if (tailTake > 4) tailTake = Math.max(4, Math.floor(tailTake * 0.8))
    else if (stackLimit > 1) stackLimit -= 1
    else break
    body = build(headTake, tailTake, stackLimit, lineLimit)
  }
  const keptLines = body.split('\n')
  const errorsKept = selectedGroups.length || 1
  const preview = `${body}${markerFor({ removed: Math.max(1, text.length - body.length), omitted: Math.max(0, middleEnd - middleStart), errors: errorsKept })}`
  if (preview.length >= text.length) {
    // 极端情况：头尾本身占满原文，无法更短，保持安全不折。
    return null
  }
  const removed = Math.max(0, text.length - preview.length)
  return { text: preview, removed, errors: errorsKept, keptLines: keptLines.length }
}
