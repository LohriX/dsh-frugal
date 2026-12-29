/**
 * 回读工具：frugal_context。
 *
 * 支持：
 * - list：列出当前会话里 Frugal 原地小切 / 阶段折叠 / 官方压缩摘要的可回读记录；
 * - read：按被替换的旧事件 seq、官方 compactionId、frugal-cuts 备份路径或
 *   thrift-spill 入站归档（ref=ingress:<callId> / path）读取原文/摘要；
 * - find：在旧事件、官方摘要与入站归档中搜索关键词。
 *
 * 旧事件仍保留在只追加的会话日志中，所以分叉会话继承的历史事件也能按 seq 回读；
 * 备份文件只是额外保险，过期后仍可从会话日志读取。
 */
import { mkdir, readFile, readdir, stat as statFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve as resolvePath, sep } from 'node:path'
import { activeCompactionFor, cutsDir, LOCAL_CUT_MARKER } from './local-cut.js'
import { readShadow, sha256Hex } from './shadow.js'
import { findInheritedBackup, inheritedNote, verifyInheritedOwner } from './inheritance.js'
import { sanitizeTag } from './util.js'

export const STAGE_FOLD_MARKER = '[dsh-frugal 阶段折叠]'
export const OFFICIAL_BACKUP_PREFIX = 'official-'
const READ_LIMIT = 20000

function clip(text, limit = READ_LIMIT) {
  const value = String(text ?? '')
  if (value.length <= limit) return value
  return value.slice(0, limit) + `\n\n[... 已截断，原 ${value.length} 字符；完整内容请用 read 按行读取或缩小查询范围 ...]`
}

/**
 * 按行/列分页读取：offset 从 1 开始，limit 为行数（或每行字符数），
 * column 为每行起始列（1 开始）。未提供分页参数时退回 clip。
 */
export function paginateText(text, options = {}) {
  const value = String(text ?? '')
  const hasPaging = options.offset !== undefined || options.limit !== undefined || options.column !== undefined
  if (!hasPaging) return clip(value)
  const lines = value.split(/\r?\n/)
  const totalLines = lines.length
  const offset = Math.max(1, Math.floor(Number(options.offset) || 1))
  const limit = Math.min(2000, Math.max(1, Math.floor(Number(options.limit) || 200)))
  const column = options.column !== undefined ? Math.max(1, Math.floor(Number(options.column) || 1)) : 0
  const end = Math.min(totalLines, offset + limit - 1)
  const out = []
  let chars = 0
  for (let index = offset - 1; index < end; index += 1) {
    let line = lines[index]
    if (column > 0) line = line.slice(column - 1, column - 1 + limit)
    const rendered = `${index + 1}: ${line}`
    if (chars + rendered.length > READ_LIMIT && out.length > 0) break
    out.push(rendered)
    chars += rendered.length + 1
  }
  const lastLine = offset + out.length - 1
  const header = column > 0
    ? `[分页：第 ${offset}–${lastLine} 行 / 共 ${totalLines} 行；每行第 ${column}–${column + limit - 1} 列]`
    : `[分页：第 ${offset}–${lastLine} 行 / 共 ${totalLines} 行]`
  const next = lastLine < totalLines ? `\n[下一页：offset=${lastLine + 1}${column > 0 ? `, column=${column}` : ''}, limit=${limit}]` : ''
  return `${header}\n${out.join('\n')}${next}`
}

/**
 * 解析可寻址引用：`fold:<id>#L12-L40`、`cut:<id>#L12`、`ingress:<id>#L12-L40`、
 * `official:<id>#L12-L40`、`shadow:<sha>#L12-L40`、`seq:<n>#L12-L40`。
 * 返回 { kind, id, offset, limit, column } 或 null。
 */
export function parseReadRef(ref) {
  if (typeof ref !== 'string' || !ref.trim()) return null
  const match = /^(?:(fold|cut|ingress|official|shadow|seq):)?([^#]+?)(?:#L(\d+)(?:-L?(\d+))?)?$/.exec(ref.trim())
  if (!match) return null
  const [, kind = 'seq', id, start, end] = match
  const offset = start ? Math.max(1, Number(start)) : undefined
  const limit = start ? Math.max(1, (end ? Number(end) : Number(start)) - Number(start) + 1) : undefined
  return { kind, id: id.trim(), offset, limit, column: undefined }
}

function blockText(block) {
  if (!block || typeof block !== 'object') return ''
  if (block.type === 'text' && typeof block.text === 'string') return block.text
  if (block.type === 'tool-call') return `[tool-call] ${block.name || '未知工具'} ${typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')}`
  if (block.type === 'image') return '[image]'
  if (block.type === 'reasoning' || block.type === 'thinking') return ''
  return `[${block.type || 'block'}]`
}

export function messageTextForRead(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(blockText).filter((part) => part.length > 0).join('\n')
}

function eventText(session, event) {
  if (!event) return ''
  if (event.type === 'compaction/summary') return String(event.data?.summary ?? '')
  try {
    return messageTextForRead(session.deriveEventMessage(event))
  } catch {
    return ''
  }
}

function cardTextOf(event) {
  const content = event?.data?.message?.content ?? event?.data?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.filter((block) => block && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
}

/** 扫描当前会话日志，找出 Frugal 自己写入的原地小切与阶段折叠记录。 */
export function collectCutRecords(session) {
  let events
  try {
    events = session.snapshotEvents()
  } catch {
    return []
  }
  const records = []
  for (let index = 0; index < events.length - 1; index += 1) {
    const event = events[index]
    if (event?.type !== 'compaction/prune') continue
    const next = events[index + 1]
    if (!next || next.surfaceOp?.op !== 'replace') continue
    const cardText = cardTextOf(next)
    if (next.type === 'tool/result' && cardText.includes(LOCAL_CUT_MARKER)) {
      const seq = event.data?.shadowedSeqs?.[0]
      if (Number.isInteger(seq)) {
        records.push({
          kind: 'cut',
          seq,
          replacementSeq: next.seq,
          toolCallId: next.data?.message?.toolCallId || '',
          cardChars: cardText.length,
          cardText,
        })
      }
    } else if (next.type === 'user/message' && cardText.includes(LOCAL_CUT_MARKER)) {
      const shadowedSeqs = Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs.filter(Number.isInteger) : []
      if (shadowedSeqs.length > 0) {
        records.push({
          kind: 'cut',
          wholeTurn: true,
          seq: shadowedSeqs[0],
          startSeq: event.data?.shadowedRange?.start ?? shadowedSeqs[0],
          endSeq: event.data?.shadowedRange?.end ?? shadowedSeqs[shadowedSeqs.length - 1],
          shadowedSeqs,
          replacementSeq: next.seq,
          toolCallId: '',
          cardChars: cardText.length,
          cardText,
        })
      }
    } else if (next.type === 'user/message' && cardText.includes(STAGE_FOLD_MARKER)) {
      const shadowedSeqs = Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs.filter(Number.isInteger) : []
      if (shadowedSeqs.length > 0) {
        records.push({
          kind: 'fold',
          startSeq: event.data?.shadowedRange?.start ?? shadowedSeqs[0],
          endSeq: event.data?.shadowedRange?.end ?? shadowedSeqs[shadowedSeqs.length - 1],
          shadowedSeqs,
          replacementSeq: next.seq,
          cardChars: cardText.length,
          cardText,
        })
      }
    }
  }
  return records
}

/** 扫描当前会话日志里的官方压缩摘要（compaction/summary）。 */
export function collectOfficialSummaries(session) {
  let events
  try {
    events = session.snapshotEvents()
  } catch {
    return []
  }
  return events
    .filter((event) => event?.type === 'compaction/summary')
    .map((event) => ({
      compactionId: event.data?.compactionId || '',
      seq: event.seq,
      summary: String(event.data?.summary ?? ''),
      shadowedRange: event.data?.shadowedRange,
      shadowedSeqs: Array.isArray(event.data?.shadowedSeqs) ? event.data.shadowedSeqs : [],
      shadowedTokenCount: event.data?.shadowedTokenCount,
      provider: event.data?.provider,
      model: event.data?.model,
    }))
}

function readShadowedEvent(session, seq) {
  let event
  try {
    event = session.eventAt(seq)
  } catch {
    return null
  }
  if (!event) return null
  const text = eventText(session, event)
  return { seq, type: event.type, text }
}

async function listBackups(sessionId) {
  const dir = cutsDir()
  let names
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const tag = sanitizeTag(sessionId)
  const tag32 = tag.slice(0, 32)
  const out = []
  for (const name of names) {
    if (!/\.(txt|json)$/.test(name)) continue
    const path = join(dir, name)
    let info
    try {
      info = await statFile(path)
    } catch {
      continue
    }
    if (!info.isFile()) continue
    if (name.startsWith(OFFICIAL_BACKUP_PREFIX)) {
      try {
        const data = JSON.parse(await readFile(path, 'utf8'))
        if (data?.sessionId === sessionId) out.push({ name, path, size: info.size, mtime: info.mtimeMs, kind: 'official', compactionId: data.compactionId || '' })
      } catch { /* ignore */ }
      continue
    }
    if (!name.includes(tag) && !name.includes(tag32)) continue
    let header = ''
    try {
      header = (await readFile(path, 'utf8')).slice(0, 600)
    } catch { /* ignore */ }
    const seqMatch = /# 原事件序号: (\d+)/.exec(header)
    const rangeMatch = /# 范围: (\d+)\.\.(\d+)/.exec(header)
    const toolMatch = /# 工具: (.+)/.exec(header)
    out.push({
      name,
      path,
      size: info.size,
      mtime: info.mtimeMs,
      kind: rangeMatch ? 'fold' : 'cut',
      seq: seqMatch ? Number(seqMatch[1]) : undefined,
      startSeq: rangeMatch ? Number(rangeMatch[1]) : undefined,
      endSeq: rangeMatch ? Number(rangeMatch[2]) : undefined,
      tool: toolMatch ? toolMatch[1].trim() : undefined,
    })
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** L1 入站归档原文目录（与 index.js 的 spillDir 保持一致）。 */
function spillDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'thrift-spill')
}

function isUnder(root, full) {
  const base = resolvePath(root)
  return full === base || full.startsWith(base.endsWith(sep) ? base : base + sep)
}

/** 读取一份入站归档原文，并在 sidecar 存在时校验 SHA-256 绑定。 */
async function readIngressSpill(full) {
  try {
    const text = await readFile(full, 'utf8')
    let binding = null
    try {
      binding = JSON.parse(await readFile(`${full}.meta.json`, 'utf8'))
    } catch { /* sidecar 缺失时仍允许读取 */ }
    if (binding?.spillSha256 && binding?.spillLength === text.length && sha256Hex(text) !== binding.spillSha256) {
      return { ok: false, message: '入站归档校验失败：SHA-256 不匹配，文件可能被修改或截断。' }
    }
    return { ok: true, text, path: full }
  } catch (error) {
    return { ok: false, message: `读取入站归档失败：${String(error?.message || error)}` }
  }
}

/** 列出当前会话的入站归档（按修改时间倒序）。 */
async function listIngressSpills(sessionId) {
  const dir = spillDir()
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.meta.json')) continue
    const full = join(dir, name.slice(0, -'.meta.json'.length))
    try {
      const meta = JSON.parse(await readFile(join(dir, name), 'utf8'))
      if (meta?.kind !== 'ingress') continue
      if (sessionId && meta.sessionId && meta.sessionId !== sessionId) continue
      const info = await statFile(full)
      out.push({
        callId: meta.callId || '',
        tool: meta.tool || '',
        path: full,
        size: info.size,
        mtime: info.mtimeMs,
      })
    } catch { /* 跳过损坏的 sidecar */ }
  }
  return out.sort((a, b) => b.mtime - a.mtime)
}

/** 按 callId 查找入站归档原文（文件名形如 <ts>-call_<callId>.txt）。 */
async function findIngressSpillByCallId(callId) {
  const id = String(callId || '').trim()
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return ''
  const dir = spillDir()
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return ''
  }
  const suffix = `-${id}.txt`
  let best = ''
  let bestMtime = -1
  for (const name of names) {
    if (!name.endsWith(suffix)) continue
    try {
      const info = await statFile(join(dir, name))
      if (info.mtimeMs > bestMtime) {
        bestMtime = info.mtimeMs
        best = join(dir, name)
      }
    } catch { /* 跳过不可读文件 */ }
  }
  return best
}

/**
 * 从 frugal_context 的参数解析出它正在读取的入站归档路径（用于回读感知计数）。
 * 不是入站归档时返回空字符串。
 */
export async function ingressSpillPathFromArgs(args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return '' }
  }
  if (!args || typeof args !== 'object') return ''
  const ref = parseReadRef(args.ref)
  if (ref?.kind === 'ingress') return findIngressSpillByCallId(ref.id)
  if (typeof args.path === 'string' && args.path.trim()) {
    const full = resolvePath(args.path.trim())
    if (isUnder(spillDir(), full)) return full
  }
  return ''
}

async function readBackupFile(path) {
  const dir = resolvePath(cutsDir())
  const full = resolvePath(String(path || ''))
  if (isUnder(spillDir(), full)) return readIngressSpill(full)
  if (!isUnder(dir, full)) {
    return { ok: false, message: '只能读取 $DSH_HOME/frugal-cuts/ 或 $DSH_HOME/thrift-spill/ 下的备份文件。' }
  }
  try {
    const text = await readFile(full, 'utf8')
    const lines = text.split('\n')
    let headerEnd = -1
    for (let index = 0; index < lines.length; index += 1) {
      if (lines[index] === '') { headerEnd = index; break }
    }
    if (headerEnd >= 0) {
      const header = lines.slice(0, headerEnd).join('\n')
      let bodyStart = headerEnd + 1
      while (bodyStart < lines.length && lines[bodyStart] === '') bodyStart += 1
      const body = lines.slice(bodyStart).join('\n')
      const shaMatch = /^# SHA-256: ([a-f0-9]{64})$/m.exec(header)
      if (shaMatch && sha256Hex(body) !== shaMatch[1]) {
        return { ok: false, message: '备份校验失败：SHA-256 不匹配，文件可能被修改或截断。' }
      }
      const shadowMatch = /^# Shadow: ([a-f0-9]{64})$/m.exec(header)
      if (shadowMatch) {
        const shadow = await readShadow(shadowMatch[1])
        if (!shadow.ok) return { ok: false, message: `Shadow 校验失败：${shadow.error}` }
      }
    }
    return { ok: true, text, path: full }
  } catch (error) {
    return { ok: false, message: `读取备份失败：${String(error?.message || error)}` }
  }
}

async function findBackupBySeq(sessionId, seq) {
  const backups = await listBackups(sessionId)
  return backups.find((item) => item.seq === seq || (item.startSeq !== undefined && seq >= item.startSeq && seq <= item.endSeq)) || null
}

async function formatList(session, sessionId) {
  const cuts = collectCutRecords(session)
  const official = collectOfficialSummaries(session)
  const backups = await listBackups(sessionId)
  const lines = ['Frugal 可回读记录（当前会话）：']
  if (cuts.length === 0) lines.push('原地小切/阶段折叠：无')
  else {
    lines.push(`原地小切/阶段折叠（${cuts.length} 条，显示最近 ${Math.min(20, cuts.length)} 条）：`)
    for (const record of cuts.slice(-20)) {
      if (record.kind === 'cut') {
        if (record.wholeTurn) {
          lines.push(`- [cut] seq ${record.startSeq}..${record.endSeq}（整轮，${record.shadowedSeqs.length} 个旧事件，卡片 ${record.cardChars} 字符）→ read seq=${record.startSeq} 或逐个 seq`)
        } else {
          lines.push(`- [cut] seq ${record.seq}（tool/result，callId=${record.toolCallId || '未知'}，卡片 ${record.cardChars} 字符）→ read seq=${record.seq}`)
        }
      } else {
        lines.push(`- [fold] seq ${record.startSeq}..${record.endSeq}（${record.shadowedSeqs.length} 个旧事件，卡片 ${record.cardChars} 字符）→ read seq=${record.startSeq} 或逐个 seq`)
      }
    }
  }
  if (official.length === 0) lines.push('官方压缩摘要：无')
  else {
    lines.push(`官方压缩摘要（${official.length} 条，显示最近 ${Math.min(10, official.length)} 条）：`)
    for (const item of official.slice(-10)) {
      lines.push(`- compactionId=${item.compactionId || '(无)'}（seq ${item.seq}，摘要 ${item.summary.length} 字符，shadowed seqs [${item.shadowedSeqs.join(', ')}]）→ read compactionId=${item.compactionId || ''}`)
    }
  }
  lines.push(`备份文件：${backups.length} 个（frugal-cuts；可用 read path=... 读取）`)
  const spills = await listIngressSpills(sessionId)
  if (spills.length === 0) lines.push('入站归档原文：无')
  else {
    lines.push(`入站归档原文（${spills.length} 条，显示最近 ${Math.min(10, spills.length)} 条）：`)
    for (const item of spills.slice(0, 10)) {
      lines.push(`- [ingress] callId=${item.callId || '(无)'}（${item.tool || '未知工具'}，${item.size} 字节）→ read ref=ingress:${item.callId || ''}`)
    }
  }
  return lines.join('\n')
}

/** 分层目录：把当前会话的折叠/小切/官方摘要按阶段列成可回读目录。 */
export async function formatDirectory(session, sessionId) {
  const cuts = collectCutRecords(session)
  const official = collectOfficialSummaries(session)
  const lines = ['<penro_directory>', 'stage: 当前阶段（最近轮次保持原样）']
  if (cuts.length === 0 && official.length === 0) {
    lines.push('（暂无可回读的旧阶段）')
  }
  for (const record of cuts) {
    const note = inheritedNote(session, record.startSeq ?? record.seq)
    const prefix = note ? `${note} ` : ''
    if (record.kind === 'cut') {
      if (record.wholeTurn) {
        lines.push(`- ${prefix}[cut] seq ${record.startSeq}..${record.endSeq}（整轮，${record.shadowedSeqs.length} 个旧事件）→ read seq=${record.startSeq}`)
      } else {
        lines.push(`- ${prefix}[cut] seq ${record.seq}（tool/result）→ read seq=${record.seq}`)
      }
    } else {
      lines.push(`- ${prefix}[fold] seq ${record.startSeq}..${record.endSeq}（${record.shadowedSeqs.length} 个旧事件）→ read seq=${record.startSeq}`)
    }
  }
  for (const item of official) {
    lines.push(`- [official] compactionId=${item.compactionId || '(无)'}（seq ${item.seq}）→ read compactionId=${item.compactionId || ''}`)
  }
  lines.push('</penro_directory>')
  return lines.join('\n')
}

async function findInSession(session, query, limit) {
  const needle = String(query || '').toLowerCase()
  if (!needle) return 'find 需要非空的 query。'
  const max = Math.min(50, Math.max(1, Number(limit) || 20))
  const matches = []
  const pushMatches = (label, text) => {
    const lines = String(text || '').split(/\r?\n/)
    for (let index = 0; index < lines.length && matches.length < max; index += 1) {
      if (lines[index].toLowerCase().includes(needle)) {
        matches.push(`${label} 第 ${index + 1} 行：${lines[index].slice(0, 240)}`)
      }
    }
  }
  for (const record of collectCutRecords(session)) {
    if (matches.length >= max) break
    if (record.kind === 'cut') {
      const seqs = record.wholeTurn ? record.shadowedSeqs : [record.seq]
      for (const seq of seqs) {
        if (matches.length >= max) break
        const item = readShadowedEvent(session, seq)
        if (item) pushMatches(`seq ${seq}`, item.text)
      }
    } else {
      for (const seq of record.shadowedSeqs) {
        if (matches.length >= max) break
        const item = readShadowedEvent(session, seq)
        if (item) pushMatches(`seq ${seq}`, item.text)
      }
    }
  }
  for (const item of collectOfficialSummaries(session)) {
    if (matches.length >= max) break
    pushMatches(`official:${item.compactionId || item.seq}`, item.summary)
  }
  for (const item of await listIngressSpills(session.id || '')) {
    if (matches.length >= max) break
    const result = await readIngressSpill(item.path)
    if (result.ok) pushMatches(`ingress:${item.callId || item.path}`, result.text)
  }
  if (matches.length === 0) return `没有在旧内容中找到「${query}」。`
  return [`找到 ${matches.length} 处匹配（最多 ${max} 处）：`, ...matches].join('\n')
}

export function createContextTool(ctx, config) {
  return {
    name: 'frugal_context',
    description: '回读 Frugal 原地小切、阶段折叠、官方压缩摘要或 L1 入站归档的旧内容：list 列出当前会话可回读的记录；directory 输出分层目录；read 按被替换的旧事件 seq、官方 compactionId、frugal-cuts 备份 path、thrift-spill 入站归档（ref=ingress:<callId> 或 path）、Shadow 哈希 id 或可寻址引用（如 fold:<id>#L12-L40、cut:<id>#L12、ingress:<id>#L12-L40、official:<id>#L12-L40）读取（备份、入站归档与 Shadow 都会校验 SHA-256），可用 offset/limit/column 按行/列分页；find 在旧内容中搜索关键词。分叉会话继承的历史事件也可按 seq 回读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['list', 'read', 'find', 'directory'], description: '操作' },
        seq: { type: 'integer', description: '被替换的旧事件序号（list 返回）' },
        compactionId: { type: 'string', description: '官方压缩摘要的 compactionId（list 返回）' },
        path: { type: 'string', description: 'frugal-cuts 备份文件路径，或 thrift-spill 入站归档原文路径' },
        shadow: { type: 'string', description: 'Shadow 哈希 id（64 位 SHA-256）或 frugal-shadow 目录内路径' },
        ref: { type: 'string', description: '可寻址引用：fold:<id>#L12-L40 / cut:<id>#L12 / ingress:<id>#L12-L40 / official:<id>#L12-L40 / shadow:<sha>#L12-L40 / seq:<n>#L12-L40' },
        query: { type: 'string', description: 'find 搜索词' },
        limit: { type: 'integer', description: 'find 最多返回多少处匹配（1–50）' },
        offset: { type: 'integer', description: 'read 分页：起始行（1 开始）' },
        column: { type: 'integer', description: 'read 分页：每行起始列（1 开始，配合 limit 作为每行字符数）' },
      },
      required: ['action'],
    },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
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
      const session = exec?.agent?.session
      if (!session) return { message: '当前没有可用的会话上下文，无法回读。' }
      const action = String(args?.action || 'list')
      if (action === 'list') {
        const provider = activeCompactionFor(exec?.agent, ctx)
        const engineName = provider?.constructor?.name || '未知'
        return { message: `当前压缩引擎：${engineName}\n` + await formatList(session, session.id || '') }
      }
      if (action === 'find') return { message: await findInSession(session, args?.query, args?.limit) }
      if (action === 'directory') return { message: await formatDirectory(session, session.id || '') }
      if (action === 'read') {
        const ref = parseReadRef(args?.ref)
        const paging = {
          offset: args?.offset ?? ref?.offset,
          limit: args?.limit ?? ref?.limit,
          column: args?.column ?? ref?.column,
        }
        const shadowArg = typeof args?.shadow === 'string' && args.shadow.trim()
          ? args.shadow.trim()
          : (ref?.kind === 'shadow' ? ref.id : undefined)
        const pathArg = typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : undefined
        if (ref?.kind === 'ingress') {
          const spillPath = await findIngressSpillByCallId(ref.id)
          if (!spillPath) return { message: `没有找到 ingress:${ref.id} 的入站归档原文（可能已过期清理）。` }
          const result = await readIngressSpill(spillPath)
          return { message: result.ok ? paginateText(result.text, paging) : result.message }
        }
        const compactionArg = typeof args?.compactionId === 'string' && args.compactionId.trim()
          ? args.compactionId.trim()
          : (ref?.kind === 'official' ? ref.id : undefined)
        let seqArg = Number.isInteger(args?.seq) ? args.seq : (ref?.kind === 'seq' ? Number(ref.id) : undefined)
        if (ref && ['fold', 'cut', 'ingress'].includes(ref.kind)) {
          const records = collectCutRecords(session)
          const match = records.find((record) => {
            if (ref.kind === 'fold' && record.kind !== 'fold') return false
            if (ref.kind === 'cut' && record.kind !== 'cut') return false
            if (ref.kind === 'ingress') return false
            return String(record.foldId || record.startSeq || record.seq) === ref.id
              || String(record.startSeq) === ref.id
              || String(record.seq) === ref.id
          })
          if (match) seqArg = match.startSeq ?? match.seq
        }
        if (shadowArg) {
          const result = await readShadow(shadowArg)
          if (!result.ok) return { message: `Shadow 读取失败：${result.error}` }
          return { message: `Shadow ${result.sha256}（已校验）原文：\n${paginateText(result.text, paging)}` }
        }
        if (pathArg) {
          const result = await readBackupFile(pathArg)
          return { message: result.ok ? paginateText(result.text, paging) : result.message }
        }
        if (compactionArg) {
          const id = compactionArg
          const item = collectOfficialSummaries(session).find((entry) => entry.compactionId === id)
          if (item) {
            return {
              message: [
                `官方压缩摘要 compactionId=${id}（seq ${item.seq}，provider=${item.provider || '未知'}，model=${item.model || '未知'}）：`,
                paginateText(item.summary, paging),
                `被替换的旧事件 seq：[${item.shadowedSeqs.join(', ')}]；可用 read seq=<序号> 逐个回读原文。`,
              ].join('\n'),
            }
          }
          const backups = await listBackups(session.id || '')
          const backup = backups.find((entry) => entry.kind === 'official' && entry.compactionId === id)
          if (backup) {
            const result = await readBackupFile(backup.path)
            return { message: result.ok ? paginateText(result.text, paging) : result.message }
          }
          return { message: `没有找到 compactionId=${id} 的官方摘要。` }
        }
        if (Number.isInteger(seqArg)) {
          const item = readShadowedEvent(session, seqArg)
          if (item) return { message: `旧事件 seq ${item.seq}（${item.type}）原文：\n${paginateText(item.text, paging)}` }
          const inheritedBackup = await findInheritedBackup(session, seqArg)
          if (inheritedBackup) {
            const owner = verifyInheritedOwner(session, seqArg)
            if (!owner.ok) {
              return { message: `${inheritedNote(session, seqArg)}；父会话备份校验未通过（${owner.reason}），拒绝读取。` }
            }
            const result = await readBackupFile(inheritedBackup)
            if (result.ok) {
              return { message: `${inheritedNote(session, seqArg)}；已从父会话备份读取：\n${paginateText(result.text, paging)}` }
            }
          }
          const backup = await findBackupBySeq(session.id || '', seqArg)
          if (backup) {
            const result = await readBackupFile(backup.path)
            return { message: result.ok ? `会话日志中没有 seq ${seqArg}，已从备份 ${backup.name} 读取：\n${paginateText(result.text, paging)}` : result.message }
          }
          return { message: `没有找到 seq ${seqArg} 的旧事件或备份。` }
        }
        return { message: 'read 需要 seq、compactionId、path、shadow 或 ref 之一。' }
      }
      return { message: `未知 action：${action}；可用 list/read/find/directory。` }
    },
  }
}

/** 官方压缩摘要落盘备份（session/event 监听器调用）。 */
export async function writeOfficialSummaryBackup(session, event) {
  const data = event?.data
  if (!data) return ''
  const dir = cutsDir()
  await mkdir(dir, { recursive: true })
  const id = sanitizeTag(data.compactionId || event.seq)
  const path = join(dir, `${OFFICIAL_BACKUP_PREFIX}${id}.json`)
  await writeFile(path, JSON.stringify({
    sessionId: session?.id || '',
    seq: event.seq,
    compactionId: data.compactionId || '',
    summary: data.summary || '',
    shadowedRange: data.shadowedRange,
    shadowedSeqs: data.shadowedSeqs || [],
    shadowedTokenCount: data.shadowedTokenCount,
    provider: data.provider,
    model: data.model,
    savedAt: new Date().toISOString(),
  }, null, 2), 'utf8')
  return path
}
