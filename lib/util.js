/**
 * 共享小工具：数值/字符串/参数/服务访问/DSH 路径/决策日志/统计桥。
 * 各模块统一从这里导入，避免同一函数在多个文件里重复定义。
 */
import { appendFile, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export function clampInt(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.floor(number)))
}

export function clampNumber(value, min, max, fallback) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

export function sanitizeTag(value, fallback = 'x', maxLength = 64) {
  const clean = String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, maxLength)
  return clean || fallback
}

export function toList(value, fallback) {
  if (Array.isArray(value)) {
    const list = value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    return list.length > 0 ? list : fallback
  }
  if (typeof value === 'string' && value.trim()) {
    return value.split(',').map((item) => item.trim()).filter(Boolean)
  }
  return fallback
}

export function sliceStart(text, maxChars) {
  if (text.length <= maxChars) return text
  let end = Math.max(0, Math.floor(maxChars))
  const code = text.charCodeAt(end - 1)
  if (code >= 0xd800 && code <= 0xdbff) end -= 1
  return text.slice(0, end)
}

export function sliceEnd(text, maxChars) {
  if (text.length <= maxChars) return text
  let start = Math.max(0, text.length - Math.floor(maxChars))
  const code = text.charCodeAt(start)
  if (code >= 0xdc00 && code <= 0xdfff) start += 1
  return text.slice(start)
}

/** 解析工具参数里的 JSON 对象；非法/过大/非对象返回 undefined。 */
export function parseJsonArgs(raw) {
  if (!raw) return undefined
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.length > 8192) return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function getService(ctx, name) {
  try {
    const value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    return value ?? ctx?.[name]
  } catch {
    return undefined
  }
}

export function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

export function decisionLogPath() {
  return join(dshHome(), 'frugal-decisions.jsonl')
}

export async function logDecision(entry) {
  try {
    const dir = dshHome()
    await mkdir(dir, { recursive: true })
    await appendFile(decisionLogPath(), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n', 'utf8')
  } catch { /* best-effort */ }
}

/** 让独立的压缩引擎入口把原地小切/阶段折叠统计记到主插件同一份统计里。 */
export const statsBridge = {
  recordCut: null,
  recordStageFold: null,
}
