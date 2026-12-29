/**
 * 数值表预览：在入站归档 / 原地小切卡片里优先保留可逐行核验的数值表。
 *
 * 与 live-compact 的 numericTable / tablePreview 对齐：当工具输出是
 * JSON 数组（对象或数组）、NDJSON 或 CSV/TSV 时，用一张带行号的紧凑表
 * 代替头尾摘录，让模型在压缩后仍能核对具体数值与行位置。
 *
 * 纯函数，不读写文件；找不到数值表或收益不足时返回 null。
 */

const NUMERIC_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function isNumeric(value) {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string') return NUMERIC_RE.test(value.trim())
  return false
}

function cellText(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(8)))
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim()
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  try { return JSON.stringify(value) } catch { return String(value) }
}

function normalizeRows(rows, columns) {
  return rows.map((row) => {
    if (Array.isArray(row)) return columns.map((_, index) => row[index])
    if (row && typeof row === 'object') return columns.map((column) => row[column])
    return [row]
  })
}

function numericColumns(columns, rows) {
  const picked = []
  for (let index = 0; index < columns.length; index += 1) {
    let numeric = 0
    let nonEmpty = 0
    for (const row of rows) {
      const value = row[index]
      if (value === null || value === undefined || value === '') continue
      nonEmpty += 1
      if (isNumeric(value)) numeric += 1
    }
    if (nonEmpty > 0 && numeric / nonEmpty >= 0.6) picked.push(index)
  }
  return picked
}

function parseJsonTable(text) {
  let data
  try { data = JSON.parse(text) } catch { return null }
  let rows = null
  if (Array.isArray(data)) rows = data
  else if (data && typeof data === 'object') {
    for (const value of Object.values(data)) {
      if (Array.isArray(value) && value.length > 0 && value.every((item) => item && typeof item === 'object')) {
        rows = value
        break
      }
    }
  }
  if (!Array.isArray(rows) || rows.length === 0) return null
  if (!rows.every((row) => row && typeof row === 'object')) return null
  let columns
  if (Array.isArray(rows[0])) {
    const width = Math.max(...rows.map((row) => (Array.isArray(row) ? row.length : 0)))
    columns = Array.from({ length: width }, (_, index) => `c${index}`)
  } else {
    const keys = []
    for (const row of rows.slice(0, 50)) {
      for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key)
      if (keys.length >= 16) break
    }
    columns = keys.slice(0, 16)
  }
  if (columns.length === 0) return null
  return { columns, rows: normalizeRows(rows, columns), totalRows: rows.length }
}

function parseNdjsonTable(text) {
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  if (lines.length < 2) return null
  const objects = []
  for (const line of lines) {
    if (!line.startsWith('{')) return null
    try {
      const value = JSON.parse(line)
      if (!value || typeof value !== 'object' || Array.isArray(value)) return null
      objects.push(value)
    } catch { return null }
  }
  const keys = []
  for (const row of objects.slice(0, 50)) {
    for (const key of Object.keys(row)) if (!keys.includes(key)) keys.push(key)
    if (keys.length >= 16) break
  }
  if (keys.length === 0) return null
  return { columns: keys.slice(0, 16), rows: normalizeRows(objects, keys.slice(0, 16)), totalRows: objects.length }
}

function splitCsvLine(line, delimiter) {
  const cells = []
  let current = ''
  let quoted = false
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]
    if (quoted) {
      if (char === '"') {
        if (line[index + 1] === '"') { current += '"'; index += 1 } else quoted = false
      } else current += char
    } else if (char === '"') quoted = true
    else if (char === delimiter) { cells.push(current); current = '' }
    else current += char
  }
  cells.push(current)
  return cells.map((cell) => cell.trim())
}

function parseCsvTable(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim().length > 0)
  if (lines.length < 2) return null
  const sample = lines.slice(0, 5).join('\n')
  const candidates = ['\t', ',', ';', '|']
  let delimiter = null
  let best = 0
  for (const candidate of candidates) {
    const count = sample.split(candidate).length - 1
    if (count > best) { best = count; delimiter = candidate }
  }
  if (!delimiter || best === 0) return null
  const header = splitCsvLine(lines[0], delimiter)
  if (header.length < 2) return null
  const rows = lines.slice(1).map((line) => splitCsvLine(line, delimiter))
  if (rows.length === 0) return null
  const width = Math.min(header.length, 16)
  return {
    columns: header.slice(0, width).map((name, index) => name || `c${index}`),
    rows: rows.map((row) => row.slice(0, width)),
    totalRows: rows.length,
  }
}

/** 从文本中提取数值表；没有可识别的表时返回 null。 */
export function extractNumericTable(text, options = {}) {
  if (typeof text !== 'string' || text.length < 12) return null
  const trimmed = text.trim()
  let table = null
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    table = parseJsonTable(trimmed) || parseNdjsonTable(trimmed)
  }
  if (!table) table = parseCsvTable(text)
  if (!table || table.rows.length === 0) return null
  const numeric = numericColumns(table.columns, table.rows)
  if (numeric.length === 0) return null
  const maxColumns = Math.max(1, Math.min(8, Number(options.maxColumns) || 8))
  const picked = numeric.slice(0, maxColumns)
  return {
    columns: picked.map((index) => table.columns[index]),
    rows: table.rows.map((row) => picked.map((index) => row[index])),
    totalRows: table.totalRows,
    numericColumns: picked.length,
  }
}

function renderTable(table, maxChars) {
  const header = `# 数值表（共 ${table.totalRows} 行；列：${table.columns.join(' | ')}；行号从 1 开始）`
  const lines = [header]
  const rowLine = (row, index) => `[${index + 1}] ${row.map(cellText).join(' | ')}`
  const all = table.rows.map(rowLine)
  const budget = maxChars - header.length - 1
  if (budget <= 0) return null
  let used = 0
  const kept = []
  for (let index = 0; index < all.length; index += 1) {
    const line = all[index]
    if (used + line.length + 1 > budget) break
    kept.push(line)
    used += line.length + 1
  }
  if (kept.length === 0) return null
  if (kept.length < all.length) {
    // 保留首尾：先保留前一半，再从尾部补足预算。
    const headCount = Math.max(1, Math.ceil(kept.length / 2))
    const head = all.slice(0, headCount)
    const tail = []
    let tailUsed = head.reduce((sum, line) => sum + line.length + 1, 0)
    for (let index = all.length - 1; index >= headCount; index -= 1) {
      const line = all[index]
      if (tailUsed + line.length + 1 > budget) break
      tail.unshift(line)
      tailUsed += line.length + 1
    }
    const noteFor = () => {
      const omitted = all.length - head.length - tail.length
      return omitted > 0 ? `…（省略第 ${head.length + 1}–${all.length - tail.length} 行，共 ${omitted} 行）…` : ''
    }
    // 省略说明本身也占预算：超了就从尾部回退，保证整张表不超过 maxChars。
    while (tail.length > 0 && head.reduce((sum, line) => sum + line.length + 1, 0) + tail.reduce((sum, line) => sum + line.length + 1, 0) + noteFor().length + 1 > budget) {
      tail.shift()
    }
    const omittedNote = noteFor()
    lines.push(...head, ...(omittedNote ? [omittedNote] : []), ...tail)
  } else {
    lines.push(...kept)
  }
  return lines.join('\n')
}

/**
 * 构造数值表预览。返回 { text, strategy: 'numeric-table', savedChars } 或 null。
 * 只有比原文短、且至少保留一行数值时才返回。
 */
export function tablePreview(text, options = {}) {
  const maxChars = Math.max(120, Number(options.maxChars) || 2000)
  const table = extractNumericTable(text, options)
  if (!table) return null
  const rendered = renderTable(table, maxChars)
  if (!rendered || rendered.length >= text.length) return null
  return { text: rendered, strategy: 'numeric-table', savedChars: text.length - rendered.length }
}

/**
 * 数值表修订差量：比较前后两张同列数值表，只输出变化的行/单元格。
 * 返回 { text, changed, added, removed } 或 null（不是同构数值表）。
 */
export function tableDelta(beforeText, afterText, options = {}) {
  const before = extractNumericTable(beforeText, options)
  const after = extractNumericTable(afterText, options)
  if (!before || !after) return null
  if (before.columns.join('|') !== after.columns.join('|')) return null
  const maxChars = Math.max(120, Number(options.maxChars) || 1200)
  const keyOf = (row) => cellText(row[0])
  const beforeMap = new Map(before.rows.map((row, index) => [keyOf(row), { row, index }]))
  const afterMap = new Map(after.rows.map((row, index) => [keyOf(row), { row, index }]))
  const changes = []
  let changed = 0
  let added = 0
  let removed = 0
  for (const [key, current] of afterMap) {
    const previous = beforeMap.get(key)
    if (!previous) {
      added += 1
      changes.push(`+ [${current.index + 1}] ${current.row.map(cellText).join(' | ')}`)
      continue
    }
    const diffs = []
    for (let column = 0; column < after.columns.length; column += 1) {
      const oldValue = cellText(previous.row[column])
      const newValue = cellText(current.row[column])
      if (oldValue !== newValue) diffs.push(`${after.columns[column]}: ${oldValue} → ${newValue}`)
    }
    if (diffs.length > 0) {
      changed += 1
      changes.push(`~ [${current.index + 1}] ${key}: ${diffs.join('; ')}`)
    }
  }
  for (const [key, previous] of beforeMap) {
    if (afterMap.has(key)) continue
    removed += 1
    changes.push(`- [${previous.index + 1}] ${previous.row.map(cellText).join(' | ')}`)
  }
  const header = changes.length === 0
    ? `# 数值表修订：无变化（共 ${after.totalRows} 行；列：${after.columns.join(' | ')}）`
    : `# 数值表修订（较上次：${changed} 行修改，+${added} 行，-${removed} 行；共 ${after.totalRows} 行；列：${after.columns.join(' | ')}）`
  const lines = [header]
  let used = header.length
  let omitted = 0
  for (const line of changes) {
    if (used + line.length + 1 > maxChars) { omitted += 1; continue }
    lines.push(line)
    used += line.length + 1
  }
  if (omitted > 0) lines.push(`…（另有 ${omitted} 处变化因预算省略）…`)
  return { text: lines.join('\n'), changed, added, removed }
}

/**
 * 修订预览：当本次输出与上次数值表同构时，用差量代替整表。
 * 返回 { text, strategy: 'numeric-table-delta', savedChars } 或 null。
 */
export function revisionPreview(previousText, currentText, options = {}) {
  if (typeof previousText !== 'string' || typeof currentText !== 'string') return null
  const delta = tableDelta(previousText, currentText, options)
  if (!delta) return null
  if (delta.text.length >= currentText.length) return null
  return { text: delta.text, strategy: 'numeric-table-delta', savedChars: currentText.length - delta.text.length }
}

/**
 * 表修订计划：把差量按预算裁剪成可回读的修订计划（保留表头与变化行）。
 * 返回 { text, changed, added, removed, rows, omitted } 或 null。
 */
export function revisionPlan(beforeText, afterText, options = {}) {
  const delta = tableDelta(beforeText, afterText, options)
  if (!delta) return null
  const maxChars = Math.max(120, Number(options.maxChars) || 1200)
  const lines = delta.text.split('\n')
  const header = lines[0]
  const body = lines.slice(1)
  const budget = maxChars - header.length - 1
  const kept = []
  let used = 0
  for (const line of body) {
    if (used + line.length + 1 > budget) break
    kept.push(line)
    used += line.length + 1
  }
  const omitted = body.length - kept.length
  const text = [header, ...kept, ...(omitted > 0 ? [`…（另有 ${omitted} 处变化因预算省略）…`] : [])].join('\n')
  return { text, changed: delta.changed, added: delta.added, removed: delta.removed, rows: kept, omitted }
}

/** 价格提示：把 token 节省/成本折算成缓存等价 token，供卡片或 API 展示。 */
export function priceNotice({
  savedTokens = 0,
  costTokens = 0,
  netTokens = savedTokens - costTokens,
  rates = [1, 0.1, 4],
  cacheWriteMultiplier = 1,
} = {}) {
  const [rIn, rCached] = rates
  const rC = Math.max(1e-9, rCached)
  const factor = (rIn * cacheWriteMultiplier) / rC
  const savedEquiv = Math.round(Math.max(0, savedTokens) * factor)
  const netEquiv = Math.round(netTokens * factor)
  return `[dsh-frugal 价格提示] 预计省 ${Math.max(0, savedTokens)} token（按输入/缓存读费率折算约 ${savedEquiv} 缓存等价 token）；压缩成本约 ${Math.max(0, costTokens)} token；净收益约 ${netTokens} token（约 ${netEquiv} 缓存等价 token）。`
}
