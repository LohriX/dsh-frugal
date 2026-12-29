/**
 * repair-v4：会话日志的窄范围修复工具。
 *
 * 针对 prune-in-compaction 类损坏：compaction/prune 事件被写入但对应的替换事件
 * 缺失/引用错位，或替换事件的 sourceEventSeqs 指向不存在的 seq。
 * 只做保守修复：删除孤立的 prune 事件、过滤替换事件里不存在的引用；
 * 默认 dry-run，真正写入前先备份 .bak。
 *
 * 同时支持 Zstandard 压缩的会话文件：先校验/修复 Zstd 帧边界，再解压修复 JSONL，
 * 最后重新压缩写回（Node 22+ 内置 zlib.zstdCompressSync/zstdDecompressSync）。
 */
import { readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528

/** 校验 Zstandard 帧结构，返回 { ok, frames, issues }。 */
export function validateZstdFrames(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const issues = []
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    if (offset + 4 > buffer.length) { issues.push(`truncated magic at ${offset}`); break }
    const magic = buffer.readUInt32LE(offset)
    if (magic !== ZSTD_MAGIC) { issues.push(`invalid magic at ${offset}`); break }
    const start = offset
    offset += 4
    if (offset >= buffer.length) { issues.push(`truncated frame header at ${start}`); break }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    const fcsFlag = descriptor >> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictFlag = descriptor & 0x03
    if ((descriptor & 0x08) !== 0) { issues.push(`reserved bit set at ${start}`); break }
    if (!singleSegment) offset += 1 // window descriptor
    offset += [0, 1, 2, 4][dictFlag]
    offset += singleSegment ? [1, 2, 4, 8][fcsFlag] : [0, 1, 2, 4][fcsFlag]
    let last = false
    let blocks = 0
    while (!last) {
      if (offset + 3 > buffer.length) { issues.push(`truncated block header at ${offset}`); break }
      const header = buffer.readUIntLE(offset, 3)
      offset += 3
      last = (header & 1) === 1
      const type = (header >> 1) & 3
      const size = header >> 3
      if (type === 3) { issues.push(`reserved block type at ${offset - 3}`); break }
      const payload = type === 1 ? 1 : size
      if (offset + payload > buffer.length) { issues.push(`truncated block payload at ${offset}`); break }
      offset += payload
      blocks += 1
    }
    if (checksum) {
      if (offset + 4 > buffer.length) { issues.push(`truncated checksum at ${offset}`); break }
      offset += 4
    }
    frames.push({ start, end: offset, blocks })
  }
  return { ok: issues.length === 0 && frames.length > 0, frames, issues }
}

/**
 * 修复 Zstd 帧边界：若前面是完整帧、尾部是垃圾/截断帧，则截断到最后一个完整帧。
 * 返回 { buffer, changed, frames, issues }；完全无法识别时 buffer 为 null。
 */
export function repairZstdBuffer(bytes) {
  const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
  const validation = validateZstdFrames(buffer)
  if (validation.ok) return { buffer, changed: false, frames: validation.frames, issues: [] }
  if (validation.frames.length === 0) return { buffer: null, changed: false, frames: [], issues: validation.issues }
  const end = validation.frames.at(-1).end
  return {
    buffer: buffer.subarray(0, end),
    changed: end !== buffer.length,
    frames: validation.frames,
    issues: validation.issues,
  }
}

export function parseSessionLog(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { format: 'jsonl', events: [] }
  if (text.startsWith('[')) {
    try {
      const events = JSON.parse(text)
      if (Array.isArray(events)) return { format: 'json', events }
    } catch { /* fall through */ }
  }
  const lines = text.split(/\r?\n/).filter((line) => line.trim())
  const events = []
  for (const line of lines) {
    try { events.push(JSON.parse(line)) } catch { return { format: 'invalid', events: [] } }
  }
  return { format: 'jsonl', events }
}

export function validateEvents(events) {
  const issues = []
  const seqs = new Set()
  for (const event of events) {
    if (!event || typeof event !== 'object') { issues.push('non-object event'); continue }
    if (!Number.isSafeInteger(event.seq)) issues.push(`event without integer seq: ${JSON.stringify(event).slice(0, 80)}`)
    else if (seqs.has(event.seq)) issues.push(`duplicate seq ${event.seq}`)
    else seqs.add(event.seq)
    if (typeof event.type !== 'string') issues.push(`event ${event.seq} without type`)
  }
  return issues
}

/**
 * 修复事件数组：
 * - 收集所有替换事件 sourceEventSeqs 引用的 prune seq；
 * - 删除没有被任何替换事件引用的 compaction/prune 事件（孤立 prune）；
 * - 过滤替换事件 sourceEventSeqs 中不存在的 seq。
 */
export function repairEvents(events) {
  const list = Array.isArray(events) ? events : []
  const seqs = new Set(list.map((event) => event?.seq).filter((seq) => Number.isSafeInteger(seq)))
  const referencedPrunes = new Set()
  for (const event of list) {
    const refs = event?.sourceEventSeqs
    if (!Array.isArray(refs)) continue
    for (const seq of refs) {
      const target = list.find((item) => item?.seq === seq)
      if (target?.type === 'compaction/prune') referencedPrunes.add(seq)
    }
  }
  let removedPrunes = 0
  let fixedRefs = 0
  const repaired = []
  for (const event of list) {
    if (event?.type === 'compaction/prune' && !referencedPrunes.has(event.seq)) {
      removedPrunes += 1
      continue
    }
    if (Array.isArray(event?.sourceEventSeqs)) {
      const filtered = event.sourceEventSeqs.filter((seq) => seqs.has(seq))
      if (filtered.length !== event.sourceEventSeqs.length) {
        fixedRefs += 1
        repaired.push({ ...event, sourceEventSeqs: filtered })
        continue
      }
    }
    repaired.push(event)
  }
  return {
    events: repaired,
    removedPrunes,
    fixedRefs,
    changed: removedPrunes > 0 || fixedRefs > 0,
    issues: validateEvents(repaired),
  }
}

function isZstd(buffer) {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_MAGIC
}

export async function repairSessionFile(file, options = {}) {
  const dryRun = options.dryRun === true
  const raw = await readFile(file)
  let compressed = false
  let zstd = null
  let text
  if (isZstd(raw)) {
    compressed = true
    zstd = repairZstdBuffer(raw)
    if (!zstd.buffer) return { file, ok: false, error: 'invalid-zstd', issues: zstd.issues }
    try {
      text = zstdDecompressSync(zstd.buffer).toString('utf8')
    } catch (error) {
      return { file, ok: false, error: `zstd-decompress-failed: ${String(error?.message || error)}`, issues: zstd.issues }
    }
  } else {
    text = raw.toString('utf8')
  }
  const parsed = parseSessionLog(text)
  if (parsed.format === 'invalid') return { file, ok: false, error: 'not-jsonl-or-json' }
  const result = repairEvents(parsed.events)
  const changed = result.changed || (zstd?.changed === true)
  if (!dryRun && changed) {
    await writeFile(`${file}.bak`, raw)
    const outputText = parsed.format === 'json'
      ? JSON.stringify(result.events, null, 2)
      : result.events.map((event) => JSON.stringify(event)).join('\n') + '\n'
    const output = compressed ? zstdCompressSync(Buffer.from(outputText, 'utf8')) : outputText
    await writeFile(file, output)
  }
  return {
    file,
    ok: true,
    dryRun,
    compressed,
    format: parsed.format,
    before: parsed.events.length,
    after: result.events.length,
    removedPrunes: result.removedPrunes,
    fixedRefs: result.fixedRefs,
    zstdFrames: zstd?.frames?.length ?? 0,
    zstdRepaired: zstd?.changed === true,
    changed,
    issues: [...(zstd?.issues || []), ...result.issues],
  }
}

export async function repairTarget(target, options = {}) {
  const path = resolve(target)
  const info = await stat(path)
  if (info.isFile()) return [await repairSessionFile(path, options)]
  const names = (await readdir(path)).filter((name) => /\.(jsonl|json|zst|zstd)$/i.test(name))
  const results = []
  for (const name of names) {
    try { results.push(await repairSessionFile(join(path, name), options)) } catch (error) {
      results.push({ file: join(path, name), ok: false, error: String(error?.message || error) })
    }
  }
  return results
}
