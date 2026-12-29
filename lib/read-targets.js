/**
 * 读取目标路径识别：判断一次 shell 工具调用是否只是“读取文件正文”。
 *
 * 与 live-compact 的 read-targets 对齐：cat/head/tail/sed -n/grep/rg/awk/jq/
 * Get-Content/Select-String 等只读命令，且操作数是 POSIX/Windows/UNC/相对路径时，
 * 视为读取类工具，走 read 的 12K token 归档阈值，而不是普通工具的更低阈值。
 *
 * 搜索表达式、脚本、重定向写入、原地修改（sed -i）等一律不算读取。
 */
import { posix, win32 } from 'node:path'

const SHELL_TOOLS = new Set([
  'bash', 'sh', 'shell', 'zsh', 'exec', 'exec_command', 'run_command',
  'pwsh', 'powershell', 'cmd', 'terminal', 'run_shell',
])

const READ_COMMANDS = new Set([
  'cat', 'head', 'tail', 'sed', 'grep', 'egrep', 'fgrep', 'rg', 'awk', 'jq',
  'cut', 'sort', 'uniq', 'wc', 'nl', 'more', 'less', 'type', 'tac', 'rev',
  'get-content', 'gc', 'select-string', 'sls', 'findstr', 'bat',
])

const NON_READ_COMMANDS = new Set([
  'echo', 'printf', 'tee', 'ls', 'dir', 'rm', 'del', 'mv', 'move', 'cp', 'copy',
  'touch', 'mkdir', 'chmod', 'chown', 'ln', 'find', 'git', 'curl', 'wget',
  'python', 'python3', 'node', 'npm', 'pnpm', 'yarn', 'go', 'cargo', 'dotnet',
  'make', 'cmake', 'gcc', 'clang', 'javac', 'java', 'docker', 'kubectl',
  'set-content', 'add-content', 'out-file', 'sc', 'start-process', 'invoke-expression',
])

const WRITE_REDIRECT_RE = /(^|[^<])>{1,2}(?!&)/

function tokenize(segment) {
  const tokens = []
  let current = ''
  let quote = null
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]
    if (quote) {
      if (char === quote) quote = null
      else current += char
    } else if (char === '"' || char === "'") {
      quote = char
    } else if (/\s/.test(char)) {
      if (current) { tokens.push(current); current = '' }
    } else {
      current += char
    }
  }
  if (current) tokens.push(current)
  return tokens
}

function splitSegments(command) {
  // 保留管道/逻辑运算符分隔；引号内的分隔符不切。
  const segments = []
  let current = ''
  let quote = null
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (quote) {
      current += char
      if (char === quote) quote = null
      continue
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue }
    if (char === ';' || char === '\n') { segments.push(current); current = ''; continue }
    if ((char === '&' && command[index + 1] === '&') || (char === '|' && command[index + 1] === '|')) {
      segments.push(current); current = ''; index += 1; continue
    }
    if (char === '|') { segments.push(current); current = ''; continue }
    current += char
  }
  if (current) segments.push(current)
  return segments.map((segment) => segment.trim()).filter(Boolean)
}

/** 规范化读取路径；不是路径（空、选项、URL、通配符）时返回 null。 */
export function normalizeReadPath(value) {
  if (typeof value !== 'string') return null
  const raw = value.trim().replace(/^['"]|['"]$/g, '')
  if (!raw || raw.startsWith('-') || raw.startsWith('$') || raw.startsWith('%')) return null
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null
  if (/[*?[\]{}]/.test(raw)) return null
  if (/^[A-Za-z]:[\\/]/.test(raw)) return win32.normalize(raw)
  if (raw.startsWith('\\\\')) return win32.normalize(raw)
  if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || raw.includes('/') || raw.includes('\\')) {
    return posix.normalize(raw.replace(/\\/g, '/'))
  }
  // 裸文件名（如 README.md、package.json）也算相对路径。
  if (/^[A-Za-z0-9_.-]+\.[A-Za-z0-9_-]+$/.test(raw)) return raw
  return null
}

function isOption(token) {
  return typeof token === 'string' && token.startsWith('-')
}

const VALUE_OPTIONS = {
  head: new Set(['-n', '-c']),
  tail: new Set(['-n', '-c']),
  grep: new Set(['-m', '-e', '-f', '-A', '-B', '-C', '--max-count', '--regexp', '--file', '--after-context', '--before-context', '--context']),
  egrep: new Set(['-m', '-e', '-f', '-A', '-B', '-C']),
  fgrep: new Set(['-m', '-e', '-f', '-A', '-B', '-C']),
  rg: new Set(['-m', '-e', '-f', '-A', '-B', '-C', '-g', '-t', '-T', '--glob', '--type', '--max-count']),
  sed: new Set(['-e', '-f', '--expression', '--file']),
  awk: new Set(['-F', '-v', '-f']),
  jq: new Set(['--arg', '--argjson', '-f', '--from-file']),
  cut: new Set(['-b', '-c', '-d', '-f', '--bytes', '--characters', '--delimiter', '--fields']),
  sort: new Set(['-k', '-t', '-o', '--key', '--field-separator', '--output']),
  uniq: new Set(['-f', '-s', '-w']),
  nl: new Set(['-b', '-w', '-s', '-v']),
  'get-content': new Set(['-encoding', '-totalcount', '-head', '-tail', '-readcount']),
  gc: new Set(['-encoding', '-totalcount', '-head', '-tail', '-readcount']),
  'select-string': new Set(['-pattern', '-encoding', '-context']),
  sls: new Set(['-pattern', '-encoding', '-context']),
  findstr: new Set(['/c', '/g', '/f']),
}

function operandsFor(command, args) {
  const valueOptions = VALUE_OPTIONS[command] || new Set()
  const operands = []
  let skipNext = false
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (skipNext) { skipNext = false; continue }
    if (isOption(token)) {
      if (valueOptions.has(token.toLowerCase())) skipNext = true
      continue
    }
    operands.push(token)
  }
  return operands
}

function filesForCommand(command, args) {
  const name = command.toLowerCase()
  if (name === 'sed') {
    if (args.some((arg) => /^-(?:i|i\.|in-place)/i.test(arg) || arg === '--in-place')) return []
    // sed 的第一个非选项参数是脚本，其余是文件；-e 时全部非选项参数都是文件。
    const hasScriptFlag = args.some((arg) => arg === '-e' || arg === '-f' || arg === '--expression' || arg === '--file')
    const operands = operandsFor(name, args)
    return hasScriptFlag ? operands : operands.slice(1)
  }
  if (name === 'grep' || name === 'egrep' || name === 'fgrep' || name === 'rg' || name === 'awk' || name === 'jq') {
    const hasPatternFlag = args.some((arg) => /^-(?:e|f)$/i.test(arg) || arg === '--regexp' || arg === '--file' || arg === '--from-file')
    const operands = operandsFor(name, args)
    return hasPatternFlag ? operands : operands.slice(1)
  }
  if (name === 'findstr') {
    const hasInlinePattern = args.some((arg) => /^\/c:/i.test(arg))
    const operands = operandsFor(name, args)
    return hasInlinePattern ? operands : operands.slice(1)
  }
  if (name === 'select-string' || name === 'sls') {
    // Select-String -Path file -Pattern x：-Path 的值是文件；没有 -Path 时第一个非选项参数是 pattern。
    const hasPathFlag = args.some((arg) => /^-(?:Path|LiteralPath)$/i.test(arg))
    const operands = operandsFor(name, args)
    return hasPathFlag ? operands : operands.slice(1)
  }
  return operandsFor(name, args)
}

/** 解析 shell 命令；纯读取时返回 { isRead: true, paths }，否则 null。 */
export function parseShellReadTargets(command) {
  if (typeof command !== 'string' || !command.trim()) return null
  if (WRITE_REDIRECT_RE.test(command)) return null
  const segments = splitSegments(command)
  if (segments.length === 0) return null
  const paths = []
  for (const segment of segments) {
    const tokens = tokenize(segment)
    if (tokens.length === 0) continue
    // 去掉前置环境变量赋值（FOO=bar cat file）。
    let start = 0
    while (start < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[start])) start += 1
    const commandToken = tokens[start]
    if (!commandToken) return null
    const base = commandToken.replace(/^.*[\\/]/, '').toLowerCase()
    if (NON_READ_COMMANDS.has(base)) return null
    if (!READ_COMMANDS.has(base)) return null
    const args = tokens.slice(start + 1)
    const files = filesForCommand(base, args)
    const normalized = files.map(normalizeReadPath).filter(Boolean)
    if (normalized.length === 0) return null
    paths.push(...normalized)
  }
  return paths.length > 0 ? { isRead: true, paths } : null
}

/** 工具级入口：read 工具或只读 shell 命令。 */
export function classifyReadTarget(toolName, args) {
  const name = String(toolName || '').toLowerCase()
  if (name === 'read' || name === 'read_file' || name === 'readfile' || name === 'get_file' || name === 'view_file'
    || name === 'ops_inspect_local_file' || name === 'ops_grep') {
    const path = normalizeReadPath(args?.path ?? args?.file_path ?? args?.file)
    return { isRead: true, paths: path ? [path] : [] }
  }
  if (!SHELL_TOOLS.has(name)) return null
  const command = typeof args?.command === 'string' ? args.command : typeof args?.cmd === 'string' ? args.cmd : ''
  return parseShellReadTargets(command)
}

export { SHELL_TOOLS, READ_COMMANDS }
