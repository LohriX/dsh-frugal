/**
 * 分叉继承：分叉/回退会话会继承父会话的历史事件（inheritedEventCount）。
 *
 * Frugal 的旧事件本身仍在子会话的只追加日志里，按 seq 可直接回读；
 * 这里补的是“父会话备份解析”与“继承标记”：
 * - inheritedInfo(session, seq)：判断 seq 是否位于继承前缀；
 * - findInheritedBackup(session, seq)：在 frugal-cuts 中按父会话 id 与 seq/区间
 *   找到对应备份文件，供子会话回读父会话的原文。
 */
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { cutsDir } from './local-cut.js'

export function inheritedInfo(session, seq) {
  const limit = Number(session?.inheritedEventCount) || 0
  const header = session?.header || {}
  const parentSession = header.parentSession || null
  const seeded = header.isSeeded === true
  const inherited = limit > 0 && Number.isFinite(Number(seq)) && Number(seq) < limit
  return {
    inherited,
    parentSession,
    inheritedEventCount: limit,
    seeded,
    origin: header.origin || null,
  }
}

function backupMatchesSeq(name, seq) {
  // 整轮备份：<ts>-<session>-round-<start>-<end>-<index>.txt
  const round = name.match(/-round-(\d+)-(\d+)-(\d+)\.txt$/)
  if (round) return seq >= Number(round[1]) && seq <= Number(round[2])
  // 单结果备份：<ts>-<session>-<seq>-<index>.txt
  const single = name.match(/-(\d+)-(\d+)\.txt$/)
  if (single) return Number(single[1]) === seq
  // 阶段折叠备份：<ts>-<session>-fold-<start>-<end>.txt
  const fold = name.match(/-fold-(\d+)-(\d+)\.txt$/)
  if (fold) return seq >= Number(fold[1]) && seq <= Number(fold[2])
  return false
}

/** 在 frugal-cuts 中查找继承前缀事件对应的父会话备份。 */
export async function findInheritedBackup(session, seq) {
  const info = inheritedInfo(session, seq)
  if (!info.inherited) return null
  const dir = cutsDir()
  let names = []
  try { names = await readdir(dir) } catch { return null }
  const candidates = names
    .filter((name) => name.endsWith('.txt'))
    .filter((name) => !info.parentSession || name.includes(`-${info.parentSession}-`))
  for (const name of candidates) {
    if (backupMatchesSeq(name, Number(seq))) return join(dir, name)
  }
  return null
}

/** 继承前缀的只读说明，供 frugal_context 输出。 */
export function inheritedNote(session, seq) {
  const info = inheritedInfo(session, seq)
  if (!info.inherited) return ''
  const parent = info.parentSession ? `父会话 ${info.parentSession}` : '父会话（未记录 id）'
  return `[inherited] seq ${seq} 位于继承前缀（< ${info.inheritedEventCount}，${parent}）`
}

function eventAt(session, seq) {
  try {
    if (typeof session?.eventAt === 'function') return session.eventAt(seq)
    if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents().find((event) => event?.seq === seq)
  } catch { /* ignore */ }
  return undefined
}

function sameEvent(child, candidate, seq) {
  const a = eventAt(child, seq)
  const b = eventAt(candidate, seq)
  if (!a || !b) return false
  return isDeepStrictEqual(a, b)
}

/**
 * 继承前缀的 owner 校验（对齐 live-compact 的 inheritedSource 思路）：
 * - 子会话必须带 isSeeded 且 seq 位于 inheritedEventCount 之前；
 * - 继承边界（seq = inheritedEventCount）必须是 session/end-seed 且 data.inherited；
 * - 有 parentSession 时校验父会话存在且事件逐字节一致；
 * - 无 parentSession 时在候选会话中找唯一 owner（同 cwd、inheritedEventCount <= seq、
 *   事件 deep-equal）；0 个或多个候选都拒绝。
 */
export function verifyInheritedOwner(session, seq, options = {}) {
  const info = inheritedInfo(session, seq)
  if (!info.inherited) return { ok: false, reason: 'not-inherited' }
  if (!info.seeded) return { ok: false, reason: 'not-seeded' }
  const boundary = eventAt(session, info.inheritedEventCount)
  if (!boundary || boundary.type !== 'session/end-seed' || boundary.data?.inherited !== true) {
    return { ok: false, reason: 'bad-boundary' }
  }
  const sessions = options.sessions
  const list = typeof sessions?.list === 'function'
    ? sessions.list()
    : Array.isArray(sessions) ? sessions : sessions instanceof Map ? [...sessions.values()] : []
  const get = (id) => {
    if (typeof sessions?.get === 'function') return sessions.get(id)
    if (sessions instanceof Map) return sessions.get(id)
    return list.find((candidate) => candidate?.id === id || candidate?.header?.id === id)
  }
  if (info.parentSession) {
    const parent = get(info.parentSession)
    if (!parent) return { ok: false, reason: 'parent-missing' }
    if (parent.id === session.id) return { ok: false, reason: 'self-parent' }
    if (!sameEvent(session, parent, seq)) return { ok: false, reason: 'event-mismatch' }
    return { ok: true, ownerId: parent.id || parent.header?.id, reason: 'parent-verified' }
  }
  const cwd = session.header?.cwd
  const candidates = []
  for (const candidate of list) {
    const id = candidate?.id || candidate?.header?.id
    if (!id || id === session.id) continue
    if (candidate?.header?.cwd !== cwd) continue
    const limit = Number(candidate?.inheritedEventCount) || 0
    if (limit > seq) continue
    if (sameEvent(session, candidate, seq)) candidates.push(id)
  }
  if (candidates.length !== 1) return { ok: false, reason: candidates.length === 0 ? 'owner-missing' : 'owner-ambiguous' }
  return { ok: true, ownerId: candidates[0], reason: 'unique-owner' }
}
