/**
 * Shadow 安全层：内容寻址的不可变原文归档。
 *
 * 与 live-compact 的 Shadow 对齐的核心安全属性：
 * - 哈希身份：归档 ID = 原文 SHA-256，文件名即哈希；读取时重新计算并比对，
 *   内容被篡改/截断会返回 hash-mismatch，而不是把损坏内容当原文。
 * - 原子写入：先写临时文件再 rename；已存在且哈希一致时复用，不覆盖。
 * - ACL：读取只允许 $DSH_HOME/frugal-shadow/ 内的真实文件（realpath 校验），
 *   拒绝符号链接/路径穿越到目录外。
 * - 元数据 sidecar：记录 kind、sessionId、seqs、长度、创建时间，便于审计。
 *
 * 不复制 live-compact 的完整 Shadow 实现（197KB），但提供同样的
 * “哈希身份 + 不可变 + 路径约束 + 读取校验”安全语义。
 */
import { createHash, randomUUID } from 'node:crypto'
import { clampInt } from './util.js'
import { mkdir, readdir, readFile, realpath, rename, stat as statFile, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'

export function shadowDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'frugal-shadow')
}

export function sha256Hex(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex')
}

export const DEFAULT_SHADOW = {
  retentionDays: 7,
  maxFiles: 500,
  maxBytes: 0,
}

export function resolveShadowConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    retentionDays: clampInt(input.retentionDays, 0, 3650, DEFAULT_SHADOW.retentionDays),
    maxFiles: clampInt(input.maxFiles, 0, 100000, DEFAULT_SHADOW.maxFiles),
    maxBytes: clampInt(input.maxBytes, 0, 100000000000, DEFAULT_SHADOW.maxBytes),
  }
}

function shadowPath(id) {
  return join(shadowDir(), `${id}.txt`)
}

/**
 * 归档一段原文。返回 { id, sha256, path, length, reused }。
 * 同一内容重复归档会复用已有文件（内容寻址）。
 */
export async function archiveShadow(text, meta = {}) {
  const body = String(text ?? '')
  const sha256 = sha256Hex(body)
  const id = sha256
  const dir = shadowDir()
  await mkdir(dir, { recursive: true })
  const path = shadowPath(id)
  try {
    const existing = await readFile(path, 'utf8')
    if (sha256Hex(existing) === sha256) {
      return { id, sha256, path, length: body.length, reused: true }
    }
  } catch { /* not exists or unreadable */ }
  const tmp = join(dir, `.${id}.${randomUUID()}.tmp`)
  await writeFile(tmp, body, 'utf8')
  try {
    await rename(tmp, path)
  } catch (error) {
    // Windows 上 rename 覆盖已存在文件可能失败；若已有内容哈希一致则复用。
    try {
      const existing = await readFile(path, 'utf8')
      if (sha256Hex(existing) === sha256) {
        await unlink(tmp).catch(() => {})
        return { id, sha256, path, length: body.length, reused: true }
      }
    } catch { /* ignore */ }
    await unlink(tmp).catch(() => {})
    throw error
  }
  try {
    await writeFile(join(dir, `${id}.json`), JSON.stringify({
      id,
      sha256,
      length: body.length,
      createdAt: new Date().toISOString(),
      ...meta,
    }), 'utf8')
  } catch { /* metadata is best-effort */ }
  return { id, sha256, path, length: body.length, reused: false }
}

/**
 * 读取并校验 Shadow。idOrPath 可以是 64 位 SHA-256，也可以是 shadow 目录内的路径。
 * 返回 { ok, text, sha256, path } 或 { ok:false, error }。
 */
export async function readShadow(idOrPath) {
  const dir = resolve(shadowDir())
  let path
  let expected = null
  if (typeof idOrPath === 'string' && /^[a-f0-9]{64}$/i.test(idOrPath.trim())) {
    expected = idOrPath.trim().toLowerCase()
    path = join(dir, `${expected}.txt`)
  } else if (typeof idOrPath === 'string' && idOrPath.trim()) {
    path = resolve(idOrPath.trim())
  } else {
    return { ok: false, error: 'missing-id' }
  }
  let real
  try {
    real = await realpath(path)
  } catch {
    return { ok: false, error: 'not-found' }
  }
  const rel = relative(dir, real)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    return { ok: false, error: 'outside-shadow' }
  }
  let text
  try {
    text = await readFile(real, 'utf8')
  } catch {
    return { ok: false, error: 'read-failed' }
  }
  const sha256 = sha256Hex(text)
  if (expected && sha256 !== expected) {
    return { ok: false, error: 'hash-mismatch', sha256 }
  }
  return { ok: true, text, sha256, path: real }
}

export async function verifyShadow(idOrPath) {
  const result = await readShadow(idOrPath)
  return result.ok ? { ok: true, sha256: result.sha256 } : { ok: false, error: result.error }
}

/**
 * Shadow 保留/轮转：按 retentionDays、maxFiles、maxBytes 清理最旧的归档，
 * 并删除失去对应 .txt 的孤儿 sidecar。0 表示不限制。
 */
export async function pruneShadow(config = {}, now = Date.now()) {
  const dir = shadowDir()
  let names
  try {
    names = await readdir(dir)
  } catch {
    return { removed: 0, total: 0, bytes: 0 }
  }
  const retentionDays = Number(config.retentionDays) || 0
  const maxFiles = Number(config.maxFiles) || 0
  const maxBytes = Number(config.maxBytes) || 0
  const cutoff = retentionDays > 0 ? now - retentionDays * 86400000 : 0
  const entries = []
  for (const name of names) {
    if (!name.endsWith('.txt')) continue
    try {
      const info = await statFile(join(dir, name))
      if (info.isFile()) entries.push({ name, full: join(dir, name), mtime: info.mtimeMs, size: info.size })
    } catch { /* vanished */ }
  }
  entries.sort((a, b) => b.mtime - a.mtime)
  const keep = []
  let removed = 0
  let bytes = 0
  for (const entry of entries) {
    if (cutoff > 0 && entry.mtime < cutoff) {
      try { await unlink(entry.full); removed += 1; bytes += entry.size } catch { /* ignore */ }
      continue
    }
    keep.push(entry)
  }
  if (maxFiles > 0 && keep.length > maxFiles) {
    for (const entry of keep.slice(maxFiles)) {
      try { await unlink(entry.full); removed += 1; bytes += entry.size } catch { /* ignore */ }
    }
    keep.length = maxFiles
  }
  if (maxBytes > 0) {
    let total = keep.reduce((sum, entry) => sum + entry.size, 0)
    for (let index = keep.length - 1; index >= 0 && total > maxBytes; index -= 1) {
      const entry = keep[index]
      try {
        await unlink(entry.full)
        removed += 1
        bytes += entry.size
        total -= entry.size
      } catch { /* ignore */ }
    }
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue
    const txt = name.replace(/\.json$/, '.txt')
    try {
      await statFile(join(dir, txt))
    } catch {
      try { await unlink(join(dir, name)) } catch { /* ignore */ }
    }
  }
  return { removed, total: entries.length, bytes }
}
