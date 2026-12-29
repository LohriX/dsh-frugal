/**
 * 多进程会话租约锁（lease）：用 $DSH_HOME/frugal-locks/<session>.lock 的独占创建（wx）
 * 防止两个 DSH 进程同时对同一会话做原地小切/阶段折叠，导致重复追加事件。
 *
 * 锁文件记录 pid/token/at/expiresAt；持有者定期 renew 续租，释放时校验 token
 * 再删除（原子校验，避免误删别人的锁）。持有者退出或租约过期后视为陈旧锁并清理。
 */
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { sanitizeTag } from './util.js'

export function locksDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'frugal-locks')
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function lockPath(name) {
  return join(locksDir(), `${sanitizeTag(name)}.lock`)
}

async function readLock(path) {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8'))
    return raw && typeof raw === 'object' ? raw : null
  } catch {
    return null
  }
}

async function writeAtomic(path, data) {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(data), 'utf8')
  await rename(temp, path)
}

/**
 * 尝试获取命名租约锁。成功返回 { path, token, release, renew, verify }；超时返回 null。
 */
export async function acquireLock(name, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || 0)
  const leaseMs = Math.max(1000, Number(options.leaseMs) || 30000)
  const staleMs = Math.max(1000, Number(options.staleMs) || leaseMs * 2)
  const pollMs = Math.max(10, Number(options.pollMs) || 50)
  const dir = locksDir()
  await mkdir(dir, { recursive: true })
  const path = lockPath(name)
  const token = randomUUID()
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      const handle = await open(path, 'wx')
      try {
        const now = Date.now()
        await handle.writeFile(JSON.stringify({
          pid: process.pid,
          token,
          at: now,
          expiresAt: now + leaseMs,
          leaseMs,
        }), 'utf8')
      } finally {
        await handle.close()
      }
      const verify = async () => {
        const current = await readLock(path)
        return Boolean(current && current.token === token && (current.expiresAt || 0) > Date.now())
      }
      const renew = async () => {
        const current = await readLock(path)
        if (!current || current.token !== token) return false
        const now = Date.now()
        await writeAtomic(path, { ...current, at: now, expiresAt: now + leaseMs, leaseMs })
        return true
      }
      const release = async () => {
        try {
          const current = await readLock(path)
          if (current?.token === token) await unlink(path)
        } catch { /* 已被清理或替换 */ }
      }
      return { path, token, leaseMs, release, renew, verify }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const current = await readLock(path)
        const info = await stat(path)
        const now = Date.now()
        const expired = current?.expiresAt ? current.expiresAt <= now : false
        const stale = expired
          || now - info.mtimeMs > staleMs
          || (current?.pid && current.pid !== process.pid && !pidAlive(current.pid))
        if (stale) {
          await unlink(path).catch(() => {})
          continue
        }
      } catch { /* 锁文件可能正在写入或刚被释放，重试 */ }
      if (Date.now() >= deadline) return null
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
  }
}

/** 在锁内执行 fn，期间自动续租；拿不到锁时返回 { locked: false }。 */
export async function withLock(name, fn, options = {}) {
  const lock = await acquireLock(name, options)
  if (!lock) return { locked: false, result: undefined }
  const renewEvery = Math.max(200, Math.floor(lock.leaseMs / 2))
  const timer = setInterval(() => { void lock.renew().catch(() => {}) }, renewEvery)
  timer.unref?.()
  try {
    return { locked: true, result: await fn(lock) }
  } finally {
    clearInterval(timer)
    await lock.release()
  }
}

/** 校验当前锁是否仍由 token 持有且未过期。 */
export async function verifyLock(name, token) {
  const current = await readLock(lockPath(name))
  return Boolean(current && current.token === token && (current.expiresAt || 0) > Date.now())
}
