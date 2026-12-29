/**
 * 路由与缓存检测：
 * - detectStatelessResponsesRoute：识别无状态完整重放的 Responses 路由；
 * - detectEngineMode：代理缓存检测（本地代理/网关 → local，直连云端 → cloud）；
 * - appendOnlyReason：判断会话是否处于 append-only 推理保护场景。
 */

export function detectStatelessResponsesRoute(options = {}) {
  const api = String(options.api || options.provider?.api || options.protocol || '').toLowerCase()
  const isResponses = api.includes('responses')
  const stateless = options.stateless === true
    || options.store === false
    || options.cache === false
    || options.provider?.stateless === true
  return { isResponses, stateless, statelessResponses: isResponses && stateless }
}

export function detectEngineMode(input = {}) {
  const explicit = input.engineMode || input.config?.engineMode
  if (explicit === 'local' || explicit === 'cloud') return explicit
  const baseUrl = String(
    input.baseUrl
    || input.config?.baseUrl
    || input.provider?.baseUrl
    || input.provider?.options?.baseUrl
    || '',
  ).toLowerCase()
  if (!baseUrl) return 'cloud'
  if (/localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0/.test(baseUrl)) return 'local'
  if (/proxy|gateway|relay|oneapi|newapi|litellm/.test(baseUrl)) return 'local'
  return 'cloud'
}

export function appendOnlyReason(session) {
  const header = session?.header || {}
  if (header.origin === 'subagent') return 'subagent'
  if (header.isSeeded || Number(session?.inheritedEventCount) > 0) return 'inherited'
  return null
}
