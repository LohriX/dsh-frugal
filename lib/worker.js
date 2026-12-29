/**
 * 后台 worker 调度：优先用 worker_threads 异步写 Shadow，失败/超时回退同步写入。
 * worker 懒启动、unref，不阻止进程退出；插件卸载时可调用 shutdownWorker。
 */
import { Worker } from 'node:worker_threads'
import { archiveShadow } from './shadow.js'

let worker = null
let seq = 0
const pending = new Map()
let planWorker = null
let planSeq = 0
const planPending = new Map()

function failAll(error) {
  for (const item of pending.values()) item.reject(error)
  pending.clear()
}

function ensureWorker() {
  if (worker) return worker
  try {
    worker = new Worker(new URL('./shadow-worker.mjs', import.meta.url))
    worker.on('message', (message) => {
      const item = pending.get(message?.id)
      if (!item) return
      pending.delete(message.id)
      if (message.ok) item.resolve(message.result)
      else item.reject(new Error(message.error || 'shadow worker failed'))
    })
    worker.on('error', (error) => {
      worker = null
      failAll(error instanceof Error ? error : new Error(String(error)))
    })
    worker.on('exit', () => {
      worker = null
      failAll(new Error('shadow worker exited'))
    })
    worker.unref?.()
    return worker
  } catch {
    worker = null
    return null
  }
}

/** 异步归档 Shadow；worker 不可用时回退到同步 archiveShadow。 */
export async function archiveShadowAsync(text, meta = {}, options = {}) {
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 5000)
  const active = ensureWorker()
  if (!active) return archiveShadow(text, meta)
  return new Promise((resolve, reject) => {
    const id = ++seq
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      pending.delete(id)
      archiveShadow(text, meta).then(resolve, reject)
    }, timeoutMs)
    timer.unref?.()
    pending.set(id, {
      resolve: (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value) },
      reject: (error) => { if (settled) return; settled = true; clearTimeout(timer); reject(error) },
    })
    try {
      active.postMessage({ id, text, meta })
    } catch (error) {
      pending.delete(id)
      clearTimeout(timer)
      archiveShadow(text, meta).then(resolve, reject)
    }
  })
}

export function shutdownWorker() {
  if (worker) {
    try { worker.terminate() } catch { /* ignore */ }
    worker = null
    failAll(new Error('shadow worker shut down'))
  }
  if (planWorker) {
    try { planWorker.terminate() } catch { /* ignore */ }
    planWorker = null
    for (const item of planPending.values()) item.reject(new Error('plan worker shut down'))
    planPending.clear()
  }
}

function ensurePlanWorker() {
  if (planWorker) return planWorker
  try {
    planWorker = new Worker(new URL('./plan-worker.mjs', import.meta.url))
    planWorker.on('message', (message) => {
      const item = planPending.get(message?.id)
      if (!item) return
      planPending.delete(message.id)
      if (message.ok) item.resolve(message.result)
      else item.reject(new Error(message.error || 'plan worker failed'))
    })
    planWorker.on('error', () => {
      planWorker = null
      for (const item of planPending.values()) item.reject(new Error('plan worker error'))
      planPending.clear()
    })
    planWorker.on('exit', () => {
      planWorker = null
      for (const item of planPending.values()) item.reject(new Error('plan worker exited'))
      planPending.clear()
    })
    planWorker.unref?.()
    return planWorker
  } catch {
    planWorker = null
    return null
  }
}

/**
 * 在后台 worker 里计算小切计划的 keepCount；worker 不可用或超时返回 null，
 * 调用方回退到主线程同步计算。
 */
export async function planInWorker(payload, options = {}) {
  const timeoutMs = Math.max(100, Number(options.timeoutMs) || 3000)
  const active = ensurePlanWorker()
  if (!active) return null
  return new Promise((resolve) => {
    const id = ++planSeq
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      planPending.delete(id)
      resolve(null)
    }, timeoutMs)
    timer.unref?.()
    planPending.set(id, {
      resolve: (value) => { if (settled) return; settled = true; clearTimeout(timer); resolve(value) },
      reject: () => { if (settled) return; settled = true; clearTimeout(timer); resolve(null) },
    })
    try {
      active.postMessage({ id, payload })
    } catch {
      planPending.delete(id)
      clearTimeout(timer)
      resolve(null)
    }
  })
}
