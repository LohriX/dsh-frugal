/**
 * 主插件与独立压缩引擎入口（dsh-frugal/compaction）之间的进程内策略桥。
 * 主插件 apply / 保存设置时写入；压缩引擎 summarize 时读取，保证设置页的
 * engineMode 与 firstStepPrefix 对两个入口都生效。
 */
export const policyState = {
  engineMode: 'auto',
  firstStepPrefix: false,
  firstStepPrefixText: '',
}

export function setPolicyState(policy = {}) {
  const input = policy && typeof policy === 'object' ? policy : {}
  policyState.engineMode = ['auto', 'local', 'cloud'].includes(input.engineMode) ? input.engineMode : 'auto'
  policyState.firstStepPrefix = input.firstStepPrefix === true
  policyState.firstStepPrefixText = typeof input.firstStepPrefixText === 'string' ? input.firstStepPrefixText : ''
  return policyState
}

export function getPolicyState() {
  return policyState
}
