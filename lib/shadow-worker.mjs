/**
 * Shadow 后台写入 worker：把内容寻址归档的磁盘写入移出主线程。
 * 只做 archiveShadow，不持有会话状态；失败时主线程回退到同步写入。
 */
import { parentPort } from 'node:worker_threads'
import { archiveShadow } from './shadow.js'

if (parentPort) {
  parentPort.on('message', async (message) => {
    const { id, text, meta } = message || {}
    try {
      const result = await archiveShadow(text, meta || {})
      parentPort.postMessage({ id, ok: true, result })
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: String(error?.message || error) })
    }
  })
}
