/**
 * 由 dsh-plugin-kit/sync.mjs 生成，请勿手改。
 * 源头：https://github.com/LohriX/dsh-plugin-kit
 */
/**
 * dsh-plugin-kit —— DSH 插件宿主半边的三个小工具：
 * JSON 状态文件（原子写）、带鉴权的 JSON 路由、请求体读取。
 *
 * 这个文件是源；由 sync.mjs 复制到各插件的 lib/kit.js 里使用。
 * 插件里的副本不要手改，改这里再 sync。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

/** 写一个 JSON 响应；所有错误都走这里，保证客户端拿到的形状一致。 */
export function sendJson(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(data))
}

/** 读请求体并解析成对象；超限或非法 JSON 会 reject。 */
export function readJsonBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve(text.trim() ? JSON.parse(text) : {})
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

/** 从请求里取 URL；host 头缺失时退回本机。 */
export function urlOf(req) {
  return new URL(`http://${String(req.headers?.host || '127.0.0.1')}${String(req.url || '/')}`)
}

/**
 * 一个 JSON 状态文件：读时容错（坏文件按空状态），写时先写临时文件再 rename。
 * 写入串行化，避免并发 POST 互相覆盖。
 * @param {{ file: () => string, empty: () => any, normalize?: (raw: any) => any }} options
 */
export function jsonStore({ file, empty, normalize }) {
  let queue = Promise.resolve()
  const read = async () => {
    try {
      const raw = JSON.parse(await readFile(file(), 'utf8'))
      const next = normalize ? normalize(raw) : raw
      return next ?? empty()
    } catch {
      return empty()
    }
  }
  const writeNow = async (state) => {
    const target = file()
    await mkdir(dirname(target), { recursive: true })
    const tmp = target + '.tmp'
    await writeFile(tmp, JSON.stringify(state, null, 2), 'utf8')
    await rename(tmp, target)
  }
  const write = (state) => {
    const run = queue.then(() => writeNow(state))
    queue = run.catch(() => {})
    return run
  }
  return { read, write }
}

/**
 * 注册一条 prefix 路由，异常统一转成 500 JSON。
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {string} label effect 标签
 * @param {{ path: string, auth?: 'required' | 'anonymous' | 'deny', handler: (req: any, res: any) => any }} options
 */
export function jsonRoute(ctx, label, { path, auth = 'required', handler }) {
  return ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path,
    auth,
    handler: async (req, res) => {
      try {
        await handler(req, res)
      } catch (error) {
        sendJson(res, 500, { ok: false, message: String(error?.message || error) })
      }
    },
  }), label)
}
