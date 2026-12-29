/**
 * 会话级控制状态持久化：mode / budget / paused / preset / disabled / frozen。
 * 存放在 $DSH_HOME/frugal-sessions/<sessionId>.json，重载后继续生效。
 * 写入失败不影响主流程（内存状态仍然生效）。
 */
import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function sessionStateDir() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'frugal-sessions')
}

function safeId(id) {
  return String(id || 'global').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)
}

function statePath(sessionId) {
  return join(sessionStateDir(), `${safeId(sessionId)}.json`)
}

const cache = new Map()

export function getSessionState(sessionId) {
  return (sessionId && cache.get(sessionId)) || {}
}

export async function loadSessionState(sessionId) {
  if (!sessionId) return {}
  if (cache.has(sessionId)) return cache.get(sessionId)
  try {
    const data = JSON.parse(await readFile(statePath(sessionId), 'utf8'))
    const state = data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    cache.set(sessionId, state)
    return state
  } catch {
    cache.set(sessionId, {})
    return {}
  }
}

export async function saveSessionState(sessionId, patch) {
  if (!sessionId) return {}
  const current = cache.get(sessionId) || {}
  const next = { ...current, ...patch, updatedAt: new Date().toISOString() }
  cache.set(sessionId, next)
  try {
    const dir = sessionStateDir()
    await mkdir(dir, { recursive: true })
    const path = statePath(sessionId)
    const tmp = `${path}.${process.pid}.tmp`
    await writeFile(tmp, JSON.stringify(next, null, 2), 'utf8')
    await rename(tmp, path)
  } catch { /* best-effort */ }
  return next
}

export function clearSessionState(sessionId) {
  if (sessionId) cache.delete(sessionId)
}

export async function preloadSessionStates(limit = 200) {
  try {
    const dir = sessionStateDir()
    const names = (await readdir(dir)).filter((name) => name.endsWith('.json')).slice(0, limit)
    for (const name of names) {
      try {
        const data = JSON.parse(await readFile(join(dir, name), 'utf8'))
        if (data && typeof data === 'object' && !Array.isArray(data)) {
          cache.set(name.replace(/\.json$/, ''), data)
        }
      } catch { /* ignore corrupt file */ }
    }
  } catch { /* directory missing */ }
}
