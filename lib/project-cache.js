/**
 * dsh-frugal · Project Context Cache
 *
 * 持久化项目「结构索引 + 文件指纹 + 依赖图 + 已确认知识摘要」，并在文件变更时
 * 自动让受影响摘要失效。缓存的是项目知识和索引，不缓存旧文件内容。
 *
 * 设计要点：
 * - 所有公开读取（get/status/refresh/dependents/remember/forget）都会重新扫描
 *   项目并校验磁盘文件 hash；不存在「跳过校验直接相信旧内容」的路径。
 * - state.json 单文件持久化，先写临时文件再 rename 原子替换；同进程按状态目录串行，
 *   跨进程通过带心跳的 state.lock 串行。
 * - root 用 resolve + realpath 规范化；Windows 下路径大小写/反斜杠统一后再算 projectId。
 * - 索引解析为启发式静态分析（正则/按行），不是完整语法分析：
 *   · JS/TS/JSX/TSX：import / export-from / require / 动态 import('...')
 *   · CSS/SCSS/Less：@import
 *   · HTML：相对 src/href
 *   · Python：import / from（含相对导入与包/子模块候选）
 *   · 注释或字符串里的伪 import 可能被误识别；无法解析的相对导入忽略，不记为外部依赖
 * - 所有普通文件均以 SHA-256 内容指纹检测变化；超过 maxFileBytes 的文件流式计算
 *   完整 hash（文本同时做凭据扫描），仍不解析依赖/组件。
 * - 二进制（前 8KB 含 NUL）仍计算 SHA-256 以检测变化，但不解析依赖/组件或扫描凭据。
 * - 敏感路径先于读取排除；小型文本及超大文本流式扫描疑似凭据，命中后完全不进入缓存。
 * - 旧版 40 位 SHA-1 文件指纹可在加载时对照迁移，未变化的已确认知识不会被误失效。
 */

import { createHash, randomBytes } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises'
import { builtinModules } from 'node:module'
import { homedir } from 'node:os'
import path from 'node:path'

const posix = path.posix
const IS_WIN = process.platform === 'win32'
const MAX_NOTE_TEXT = 4000
const CHANGED_LIMIT = 50
const KEY_FILES_LIMIT = 15
const OUTLINE_LIMIT = 6000
const STATE_VERSION = 1
const FILE_HASH_ALGO = 'sha256'
const LOCK_STALE_MS = 30000
const LOCK_TIMEOUT_MS = 15000
const LOCK_HEARTBEAT_MS = 5000

export const DEFAULT_PROJECT_CONFIG = {
  enabled: true,
  maxFiles: 3000,
  maxFileBytes: 524288,
  maxDepth: 12,
  ignoreDirs: [
    'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', 'dist', 'build', 'out',
    'coverage', '.cache', '.dsh', 'target', 'vendor', '__pycache__', '.venv', 'venv',
  ],
  maxProjects: 64,
  retentionDays: 30,
}

const CONFIG_LIMITS = {
  maxFiles: [1, 20000],
  maxFileBytes: [1024, 10485760],
  maxDepth: [1, 64],
  maxProjects: [0, 1000],
  retentionDays: [0, 3650],
}

/** 规范化并克隆项目缓存配置。 */
export function resolveProjectConfig(raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  return {
    enabled: normalizeEnabled(input.enabled),
    maxFiles: clampInt(input.maxFiles, DEFAULT_PROJECT_CONFIG.maxFiles, CONFIG_LIMITS.maxFiles),
    maxFileBytes: clampInt(input.maxFileBytes, DEFAULT_PROJECT_CONFIG.maxFileBytes, CONFIG_LIMITS.maxFileBytes),
    maxDepth: clampInt(input.maxDepth, DEFAULT_PROJECT_CONFIG.maxDepth, CONFIG_LIMITS.maxDepth),
    ignoreDirs: normalizeIgnoreDirs(input.ignoreDirs),
    // 0 disables the corresponding maintenance rule.
    maxProjects: clampInt(input.maxProjects, DEFAULT_PROJECT_CONFIG.maxProjects, CONFIG_LIMITS.maxProjects),
    retentionDays: clampInt(input.retentionDays, DEFAULT_PROJECT_CONFIG.retentionDays, CONFIG_LIMITS.retentionDays),
  }
}

function normalizeEnabled(value) {
  if (value === undefined || value === null) return true
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase()
    if (['false', '0', 'off', 'no'].includes(s)) return false
    if (['true', '1', 'on', 'yes'].includes(s)) return true
  }
  return Boolean(value)
}

function clampInt(value, fallback, [min, max]) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function normalizeIgnoreDirs(value) {
  let items = null
  if (typeof value === 'string') items = value.split(',')
  else if (Array.isArray(value)) items = value
  if (items) {
    const out = []
    const seen = new Set()
    for (const item of items) {
      if (typeof item !== 'string') continue
      const name = item.trim()
      if (!name) continue
      const key = IS_WIN ? name.toLowerCase() : name
      if (seen.has(key)) continue
      seen.add(key)
      out.push(name)
    }
    if (out.length > 0) return out
  }
  return [...DEFAULT_PROJECT_CONFIG.ignoreDirs]
}

function cmp(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function sha1(data) {
  return createHash('sha1').update(data).digest('hex')
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeRootKey(realRoot) {
  let key = realRoot.replace(/\\/g, '/')
  if (IS_WIN) key = key.toLowerCase()
  return key
}

/* -------------------------------------------------------------------------- */
/* 敏感信息与不可缓存路径：先于读取/索引判断，绝不记录命中内容                     */
/* -------------------------------------------------------------------------- */

// 这些目录始终排除，即使用户覆盖 ignoreDirs。普通依赖/构建目录仍由配置控制。
const ALWAYS_EXCLUDED_DIRS = new Set([
  '.git', '.dsh', '.ssh', '.gnupg', '.aws', '.azure', '.gcloud', '.kube', '.docker',
  '.direnv', '.vault', '.terraform', '.terraform.d', '.config', '.npm', '.secrets',
])

const SENSITIVE_BASENAME_RES = [
  /^.*\.env(?:\..*)?$/i,
  /^\.envrc$/i,
  /^\.flaskenv$/i,
  /^(?:credentials?|secrets?)(?:\..*)?$/i,
  /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?$/i,
  /^(?:\.npmrc|\.pypirc|\.netrc|_netrc|\.git-credentials|\.htpasswd|\.pgpass|\.my\.cnf|\.dockercfg|\.vault-token|kubeconfig)$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx|crt|cer|der|ovpn|gpg|pgp|tfstate)(?:\.backup)?$/i,
  /^service[-_]?account.*\.(?:json|pem|key|p12)$/i,
]

function isSensitiveDirectoryName(name) {
  return ALWAYS_EXCLUDED_DIRS.has(String(name || '').toLowerCase())
}

function isSensitiveRelativePath(rel) {
  const normalized = String(rel || '').replace(/\\/g, '/')
  const segments = normalized.split('/').filter(Boolean)
  if (segments.length === 0) return false
  if (segments.some((segment) => isSensitiveDirectoryName(segment))) return true
  const base = segments[segments.length - 1]
  return SENSITIVE_BASENAME_RES.some((re) => re.test(base))
}

const SENSITIVE_TEXT_RES = [
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/i,
  /PuTTY-User-Key-File-\d+/i,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,})\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{30,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  /\b(?:hf_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,})\b/,
  /\bAuthorization\s*[:=]\s*["']?(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{16,}/i,
  /["']?[A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|bearer[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|signing[_-]?key|encryption[_-]?key|secret[_-]?access[_-]?key|session[_-]?token|password|passwd|token|secret|credentials?)["']?\s*[:=]\s*["']([^"'\r\n]{8,})["']/i,
  /\b(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|REFRESH_TOKEN|CLIENT_SECRET|SECRET_KEY|PRIVATE_KEY|PASSWORD|PASSWD|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|GITHUB_TOKEN|NPM_TOKEN|OPENAI_API_KEY|ANTHROPIC_API_KEY|DEEPSEEK_API_KEY)\s*=\s*([^\s"'`#;]{8,})/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"<>]+:[^\s@/'"<>]+@/i,
]

function containsSensitiveText(text) {
  if (typeof text !== 'string' || text.length === 0) return false
  return SENSITIVE_TEXT_RES.some((re) => re.test(text))
}

function isSafeRelPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return false
  const normalized = value.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return false
  const parts = normalized.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return false
  return true
}

async function resolveRootDirectory(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new Error('项目根目录无效：必须是非空路径')
  }
  const abs = path.resolve(root.trim())
  let st
  try {
    st = await stat(abs)
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
      throw new Error(`项目根目录不存在：${abs}`, { cause: error })
    }
    throw new Error(`无法访问项目根目录：${abs}（${error?.code || error?.message || error}）`, { cause: error })
  }
  if (!st.isDirectory()) {
    throw new Error(`项目根目录不是目录：${abs}`)
  }
  try {
    return await realpath(abs)
  } catch (error) {
    throw new Error(`无法解析项目根目录：${abs}（${error?.code || error?.message || error}）`, { cause: error })
  }
}

/* -------------------------------------------------------------------------- */
/* 扫描：受 ignoreDirs / maxDepth / maxFiles 限制，跳过符号链接，确定性排序      */
/* -------------------------------------------------------------------------- */

async function collectProjectPaths(root, config) {
  const ignored = new Set(config.ignoreDirs.map((name) => (IS_WIN ? name.toLowerCase() : name)))
  const all = []
  let excludedSensitive = 0

  async function walk(absDir, relDir, depth, isRoot) {
    let entries
    try {
      entries = await readdir(absDir, { withFileTypes: true })
    } catch (error) {
      if (isRoot) {
        throw new Error(`无法读取项目根目录：${absDir}（${error?.code || error?.message || error}）`, { cause: error })
      }
      return
    }
    entries.sort((a, b) => cmp(a.name, b.name))
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue
      const name = entry.name
      const rel = relDir ? `${relDir}/${name}` : name
      if (entry.isDirectory()) {
        if (isSensitiveDirectoryName(name)) {
          excludedSensitive++
          continue
        }
        const key = IS_WIN ? name.toLowerCase() : name
        if (ignored.has(key)) continue
        // 根目录 depth=0；maxDepth 表示最多向下进入的目录层数。
        if (depth >= config.maxDepth) continue
        await walk(path.join(absDir, name), rel, depth + 1, false)
      } else if (entry.isFile()) {
        if (isSensitiveRelativePath(rel)) {
          excludedSensitive++
          continue
        }
        all.push(rel)
      }
    }
  }

  await walk(root, '', 0, true)
  all.sort(cmp)
  const truncated = all.length > config.maxFiles
  return { paths: truncated ? all.slice(0, config.maxFiles) : all, truncated, excludedSensitive }
}

function isBinaryBuffer(buf) {
  const n = Math.min(buf.length, 8192)
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true
  return false
}

async function hashLargeFile(abs, expectedSize) {
  const hash = createHash(FILE_HASH_ALGO)
  const stream = createReadStream(abs)
  let size = 0
  let head = Buffer.alloc(0)
  let carry = ''
  let sensitive = false
  try {
    for await (const chunk of stream) {
      hash.update(chunk)
      size += chunk.length
      if (head.length < 8192) {
        const take = Math.min(8192 - head.length, chunk.length)
        head = Buffer.concat([head, chunk.subarray(0, take)])
      }
      if (!sensitive && head.length >= Math.min(8192, size) && !isBinaryBuffer(head)) {
        const text = carry + chunk.toString('utf8')
        if (containsSensitiveText(text)) sensitive = true
        carry = text.slice(-8192)
      }
    }
  } catch {
    stream.destroy()
    return null
  }
  if (Number.isFinite(expectedSize) && size !== expectedSize) return null
  return { hash: hash.digest('hex'), size, binary: isBinaryBuffer(head), sensitive }
}

/* -------------------------------------------------------------------------- */
/* 启发式静态分析                                                              */
/* -------------------------------------------------------------------------- */

const JS_TS_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts'])
const SFC_EXTS = new Set(['.vue', '.svelte'])
const CSS_EXTS = new Set(['.css', '.scss', '.sass', '.less'])
const HTML_EXTS = new Set(['.html', '.htm'])
const PY_EXTS = new Set(['.py'])
const JS_RESOLVE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.vue', '.svelte', '.json']
const CSS_RESOLVE_EXTS = ['.css', '.scss', '.sass', '.less']
const HTML_RESOLVE_EXTS = ['.html', '.htm', '.js', '.mjs', '.css']
const CORE_EXTS = new Set([...JS_TS_EXTS, ...SFC_EXTS, ...PY_EXTS, ...CSS_EXTS, ...HTML_EXTS])

const BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith('node:') ? m : `node:${m}`)),
])

const PY_STDLIB = new Set([
  'os', 'sys', 're', 'json', 'math', 'cmath', 'time', 'datetime', 'pathlib', 'typing', 'collections',
  'itertools', 'functools', 'operator', 'subprocess', 'threading', 'multiprocessing', 'concurrent',
  'asyncio', 'unittest', 'logging', 'argparse', 'optparse', 'getopt', 'dataclasses', 'enum', 'abc',
  'io', 'shutil', 'tempfile', 'hashlib', 'hmac', 'random', 'secrets', 'socket', 'socketserver', 'http',
  'urllib', 'ftplib', 'smtplib', 'email', 'sqlite3', 'csv', 'base64', 'binascii', 'struct', 'pickle',
  'copy', 'copyreg', 'contextlib', 'warnings', 'traceback', 'inspect', 'importlib', 'pkgutil', 'platform',
  'signal', 'stat', 'glob', 'fnmatch', 'textwrap', 'string', 'decimal', 'fractions', 'statistics', 'queue',
  'heapq', 'bisect', 'weakref', 'types', 'numbers', 'array', 'mmap', 'gc', 'atexit', 'builtins',
  '__future__', 'sysconfig', 'site', 'codecs', 'encodings', 'locale', 'calendar', 'zoneinfo', 'uuid',
  'getpass', 'configparser', 'tomllib', 'ast', 'dis', 'token', 'tokenize', 'keyword', 'difflib', 'pprint',
  'reprlib', 'graphlib', 'select', 'selectors', 'ssl', 'ipaddress', 'sched', 'timeit', 'cProfile', 'profile',
  'pdb', 'doctest', 'zipfile', 'tarfile', 'gzip', 'bz2', 'lzma', 'zlib', 'shlex', 'cmd', 'curses',
  'readline', 'rlcompleter', 'webbrowser', 'ctypes', 'xml', 'html', 'wsgiref', 'venv', 'ensurepip',
  'zipapp', 'runpy', 'pydoc', 'idlelib', 'turtle', 'tkinter', 'wave', 'colorsys', 'mimetypes', 'netrc',
  'plistlib', 'mailbox', 'quopri', 'uu', 'xdrlib', 'faulthandler', 'tracemalloc', 'resource', 'syslog',
  'termios', 'tty', 'pty', 'pwd', 'grp', 'crypt', 'fcntl', 'msvcrt', 'winreg', 'winsound',
])

function extractJsImports(text) {
  const out = []
  const push = (value) => {
    const v = String(value || '').trim()
    if (v) out.push(v)
  }
  let m
  const importRe = /\bimport\s+(?:type\s+)?(?:[\w$*{},\s]+?\s+from\s*)?['"]([^'"\r\n]+)['"]/g
  while ((m = importRe.exec(text))) push(m[1])
  const exportRe = /\bexport\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[\s\S]*?\})\s+from\s*['"]([^'"\r\n]+)['"]/g
  while ((m = exportRe.exec(text))) push(m[1])
  const requireRe = /(?<![\w$.])require\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)/g
  while ((m = requireRe.exec(text))) push(m[2])
  const dynamicRe = /(?<![\w$.])import\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*\)/g
  while ((m = dynamicRe.exec(text))) {
    if (m[1] === '`' && m[2].includes('${')) continue
    push(m[2])
  }
  return [...new Set(out)]
}

function extractCssImports(text) {
  const out = []
  const re = /@import\s+(?:url\(\s*)?(["']?)([^"')\s;]+)\1\s*\)?/gi
  let m
  while ((m = re.exec(text))) {
    const v = m[2]?.trim()
    if (v) out.push(v)
  }
  return [...new Set(out)]
}

function extractHtmlRefs(text) {
  const out = []
  const re = /\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi
  let m
  while ((m = re.exec(text))) {
    const v = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (v) out.push(v)
  }
  return [...new Set(out)]
}

function extractPythonImports(text) {
  const cleaned = text.split(/\r?\n/).map((line) => line.replace(/#.*$/, '')).join('\n')
  const imports = []
  let m
  const fromRe = /^[ \t]*from[ \t]+(\.*)([A-Za-z_][\w.]*)?[ \t]+import[ \t]+(\([^)]*\)|[^\n;]+)/gm
  while ((m = fromRe.exec(cleaned))) {
    const level = m[1].length
    const module = m[2] || ''
    if (!level && !module) continue
    const rawNames = m[3].replace(/^\s*\(/, '').replace(/\)\s*$/, '')
    const names = rawNames
      .split(',')
      .map((part) => part.trim().replace(/\s+as\s+.*$/, '').trim())
      .filter((name) => /^[A-Za-z_]\w*$/.test(name))
    imports.push({ type: 'from', level, module, names })
  }
  const importRe = /^[ \t]*import[ \t]+([^\n;#]+)/gm
  while ((m = importRe.exec(cleaned))) {
    for (const part of m[1].split(',')) {
      const mod = part.trim().replace(/\s+as\s+.*$/, '').trim()
      if (/^[A-Za-z_][\w.]*$/.test(mod)) imports.push({ type: 'import', module: mod })
    }
  }
  return imports
}

function detectComponentNames(text) {
  const names = new Set()
  const patterns = [
    /\bfunction\s*\*?\s+([A-Z][A-Za-z0-9_$]*)\s*(?:<[^>()]*>)?\s*\(/g,
    /\bclass\s+([A-Z][A-Za-z0-9_$]*)\b/g,
    /\b(?:const|let)\s+([A-Z][A-Za-z0-9_$]*)\s*(?::[^=;\n]+)?=/g,
  ]
  for (const re of patterns) {
    let m
    while ((m = re.exec(text))) names.add(m[1])
  }
  return [...names]
}

/* -------------------------------------------------------------------------- */
/* 解析：相对路径、扩展名、index.*、Python 模块；外部包名归一化                  */
/* -------------------------------------------------------------------------- */

function buildLookup(fileList) {
  const lookup = new Map()
  for (const rel of fileList) lookup.set(IS_WIN ? rel.toLowerCase() : rel, rel)
  return lookup
}

function lookupFile(lookup, rel) {
  if (!rel) return null
  let key = posix.normalize(rel.replace(/\\/g, '/'))
  if (key.startsWith('./')) key = key.slice(2)
  if (IS_WIN) key = key.toLowerCase()
  return lookup.get(key) || null
}

function isRelativeSpec(spec) {
  const s = String(spec || '').trim()
  return s === '.' || s === '..' || s.startsWith('./') || s.startsWith('../') || s.startsWith('.\\') || s.startsWith('..\\')
}

function isIgnoredUrlOrHash(spec) {
  const s = String(spec || '').trim()
  return !s || s.startsWith('#') || s.startsWith('//') || s.startsWith('/') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)
}

function normalizeExternalSpecifier(rawSpec) {
  let s = String(rawSpec || '').trim().replace(/\\/g, '/')
  if (!s) return null
  s = s.split(/[?#]/)[0]
  if (!s || s.startsWith('.') || s.startsWith('/')) return null
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)) return null
  const parts = s.split('/').filter(Boolean)
  if (parts.length === 0) return null
  if (parts[0] === '~') return parts.length > 1 ? `~/${parts[1]}` : null
  let name
  if (s.startsWith('@')) {
    if (parts.length < 2) return null
    name = `${parts[0]}/${parts[1]}`
  } else {
    name = parts[0]
  }
  if (BUILTINS.has(name) || BUILTINS.has(s) || BUILTINS.has(name.replace(/^node:/, ''))) return null
  return name
}

function candidateRelativePaths(base, rawSpec, kind) {
  const out = []
  const seen = new Set()
  const add = (value) => {
    const n = posix.normalize(value)
    if (!n || n === '.' || n === '..' || n.startsWith('../') || n.startsWith('/')) return
    if (seen.has(n)) return
    seen.add(n)
    out.push(n)
  }
  add(base)
  const ext = posix.extname(base).toLowerCase()
  const trailingSlash = /[\\/]$/.test(rawSpec)
  if (kind === 'js') {
    if (!ext && !trailingSlash) for (const e of JS_RESOLVE_EXTS) add(base + e)
    if (ext === '.js' || ext === '.jsx' || ext === '.mjs' || ext === '.cjs') {
      const stem = base.slice(0, -ext.length)
      for (const e of ['.ts', '.tsx', '.mts', '.cts']) add(stem + e)
    }
    if (!ext || trailingSlash) for (const e of JS_RESOLVE_EXTS) add(`${base}/index${e}`)
  } else if (kind === 'css') {
    if (ext === '.css' || ext === '.scss' || ext === '.sass' || ext === '.less') {
      // exact 已在前面；@import 也可能省略扩展名。
    } else if (!ext && !trailingSlash) {
      for (const e of CSS_RESOLVE_EXTS) add(base + e)
    } else if (!trailingSlash) {
      for (const e of CSS_RESOLVE_EXTS) add(base + e)
    }
    if (!ext || trailingSlash) for (const e of CSS_RESOLVE_EXTS) add(`${base}/index${e}`)
  } else if (kind === 'html') {
    if (!ext && !trailingSlash) for (const e of HTML_RESOLVE_EXTS) add(base + e)
    if (!ext || trailingSlash) {
      add(`${base}/index.html`)
      add(`${base}/index.htm`)
    }
  }
  return out
}

function resolveRelativeFile(importer, spec, kind, lookup) {
  let clean = String(spec || '').trim().replace(/\\/g, '/')
  clean = clean.split(/[?#]/)[0] || ''
  if (!clean || clean.startsWith('/')) return null
  const dir = posix.dirname(importer)
  const base = posix.normalize(`${dir === '.' ? '' : `${dir}/`}${clean}`)
  if (!base || base === '.' || base === '..' || base.startsWith('../') || base.startsWith('/')) return null
  for (const candidate of candidateRelativePaths(base, clean, kind)) {
    const found = lookupFile(lookup, candidate)
    if (found) return found
  }
  return null
}

function resolvePythonImport(importer, info, lookup) {
  const deps = new Set()
  const externals = new Set()
  const addModulePath = (modulePath) => {
    if (!modulePath) return
    const f1 = lookupFile(lookup, `${modulePath}.py`)
    if (f1) deps.add(f1)
    const f2 = lookupFile(lookup, `${modulePath}/__init__.py`)
    if (f2) deps.add(f2)
  }

  if (info.type === 'import') {
    const parts = info.module.split('.').filter(Boolean)
    const modulePath = parts.join('/')
    addModulePath(modulePath)
    for (let i = 1; i < parts.length; i++) addModulePath(parts.slice(0, i).join('/'))
    if (deps.size === 0) {
      const top = parts[0]
      if (top && !PY_STDLIB.has(top)) externals.add(top)
    }
    return { deps: [...deps], externals: [...externals] }
  }

  // from ... import ...
  const names = info.names || []
  if (info.level > 0) {
    const dir = posix.dirname(importer)
    let base = dir === '.' ? '' : dir
    let escaped = false
    for (let i = 1; i < info.level; i++) {
      if (!base) {
        escaped = true
        break
      }
      base = posix.dirname(base) === '.' ? '' : posix.dirname(base)
    }
    if (escaped) return { deps: [], externals: [] }
    const modulePathBase = [base, info.module ? info.module.replace(/\./g, '/') : ''].filter(Boolean).join('/')
    if (info.module) addModulePath(modulePathBase)
    for (const name of names) {
      addModulePath([modulePathBase, name].filter(Boolean).join('/'))
    }
    return { deps: [...deps], externals: [] }
  }

  const parts = (info.module || '').split('.').filter(Boolean)
  const modulePath = parts.join('/')
  if (modulePath) addModulePath(modulePath)
  for (const name of names) addModulePath([modulePath, name].filter(Boolean).join('/'))
  if (deps.size === 0) {
    const top = parts[0]
    if (top && !PY_STDLIB.has(top)) externals.add(top)
  }
  return { deps: [...deps], externals: [...externals] }
}

/* -------------------------------------------------------------------------- */
/* 包清单、组件、入口、核心文件、outline                                       */
/* -------------------------------------------------------------------------- */

function parsePackageJson(text) {
  try {
    const raw = JSON.parse(String(text).replace(/^\uFEFF/, ''))
    return isPlainObject(raw) ? raw : null
  } catch {
    return null
  }
}

function buildPackageInfo(raw) {
  if (!raw) return null
  return {
    name: typeof raw.name === 'string' ? raw.name : null,
    version: typeof raw.version === 'string' ? raw.version : null,
    scripts: isPlainObject(raw.scripts) ? { ...raw.scripts } : {},
    dependencies: isPlainObject(raw.dependencies) ? { ...raw.dependencies } : {},
  }
}

function collectManifestDependencies(raw) {
  const deps = new Map()
  if (!raw) return deps
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies']) {
    const block = raw[field]
    if (!isPlainObject(block)) continue
    for (const [name, version] of Object.entries(block)) {
      const key = String(name).trim()
      if (!key || deps.has(key)) continue
      deps.set(key, typeof version === 'string' ? version : undefined)
    }
  }
  return deps
}

function dedupeComponents(list) {
  const seen = new Set()
  const out = []
  for (const item of list) {
    if (!item || typeof item.name !== 'string' || typeof item.file !== 'string') continue
    const key = `${item.file}\0${item.name}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({ name: item.name, file: item.file })
  }
  out.sort((a, b) => cmp(a.file, b.file) || cmp(a.name, b.name))
  return out
}

function computeEntryPoints(manifest, lookup) {
  const out = []
  const seen = new Set()
  const addTarget = (target) => {
    if (typeof target !== 'string') return
    let p = target.trim().replace(/\\/g, '/')
    if (!p) return
    while (p.startsWith('./')) p = p.slice(2)
    if (p.startsWith('/')) return
    p = posix.normalize(p)
    if (!p || p === '.' || p === '..' || p.startsWith('../')) return
    const found = lookupFile(lookup, p)
    if (found && !seen.has(found)) {
      seen.add(found)
      out.push(found)
    }
  }
  if (manifest) {
    addTarget(manifest.main)
    addTarget(manifest.module)
    if (typeof manifest.bin === 'string') addTarget(manifest.bin)
    else if (isPlainObject(manifest.bin)) {
      for (const key of Object.keys(manifest.bin).sort(cmp)) addTarget(manifest.bin[key])
    }
  }
  const stems = ['index', 'main', 'app', 'server', 'cli']
  const heuristic = []
  const allFiles = [...lookup.values()].sort(cmp)
  for (const file of allFiles) {
    const dir = posix.dirname(file)
    if (dir !== '.' && dir !== '' && dir !== 'src') continue
    const base = posix.basename(file)
    const dot = base.lastIndexOf('.')
    // 入口名按契约中的小写基名精确匹配，避免把 React 组件 App.jsx 误判为 app 入口。
    const stem = dot > 0 ? base.slice(0, dot) : base
    const idx = stems.indexOf(stem)
    if (idx === -1) continue
    heuristic.push({ file, idx })
  }
  heuristic.sort((a, b) => a.idx - b.idx || cmp(a.file, b.file))
  for (const item of heuristic) {
    if (!seen.has(item.file)) {
      seen.add(item.file)
      out.push(item.file)
    }
  }
  return out
}

function computeKeyFiles(fileList, entryPoints, reverse, components) {
  const out = []
  const seen = new Set()
  const add = (file) => {
    if (out.length >= KEY_FILES_LIMIT || seen.has(file)) return
    if (!fileSetHas(fileList, file)) return
    seen.add(file)
    out.push(file)
  }
  for (const f of entryPoints) add(f)
  const byDependents = fileList
    .filter((f) => (reverse[f]?.length || 0) > 0)
    .sort((a, b) => (reverse[b]?.length || 0) - (reverse[a]?.length || 0) || cmp(a, b))
  for (const f of byDependents) add(f)
  const componentFiles = [...new Set(components.map((c) => c.file))].sort(cmp)
  for (const f of componentFiles) add(f)
  const core = fileList
    .filter((f) => CORE_EXTS.has(posix.extname(f).toLowerCase()))
    .sort((a, b) => relDepth(a) - relDepth(b) || cmp(a, b))
  for (const f of core) add(f)
  return out
}

// computeKeyFiles 里用于确认文件仍在索引中的轻量判断（fileList 每次调用时固定）。
function fileSetHas(fileList, file) {
  // fileList 是已排序数组；二分查找避免每次构造 Set。
  let lo = 0
  let hi = fileList.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const cur = fileList[mid]
    if (cur === file) return true
    if (cur < file) lo = mid + 1
    else hi = mid - 1
  }
  return false
}

function relDepth(rel) {
  let depth = 1
  for (let i = 0; i < rel.length; i++) if (rel.charCodeAt(i) === 47) depth++
  return depth
}

const LANGUAGE_NAMES = new Map([
  ['.js', 'JavaScript'], ['.mjs', 'JavaScript'], ['.cjs', 'JavaScript'],
  ['.jsx', 'JSX'], ['.ts', 'TypeScript'], ['.mts', 'TypeScript'], ['.cts', 'TypeScript'], ['.tsx', 'TSX'],
  ['.vue', 'Vue'], ['.svelte', 'Svelte'], ['.py', 'Python'],
  ['.css', 'CSS'], ['.scss', 'SCSS'], ['.sass', 'Sass'], ['.less', 'Less'],
  ['.html', 'HTML'], ['.htm', 'HTML'], ['.json', 'JSON'], ['.md', 'Markdown'],
  ['.yml', 'YAML'], ['.yaml', 'YAML'], ['.toml', 'TOML'], ['.xml', 'XML'], ['.svg', 'SVG'],
  ['.sh', 'Shell'], ['.ps1', 'PowerShell'], ['.sql', 'SQL'],
])

function computeLanguages(fileList) {
  const counts = new Map()
  for (const file of fileList) {
    const ext = posix.extname(file).toLowerCase()
    const name = LANGUAGE_NAMES.get(ext) || '其他'
    counts.set(name, (counts.get(name) || 0) + 1)
  }
  const total = fileList.length || 1
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count, percent: Math.round((count / total) * 100) }))
    .sort((a, b) => b.count - a.count || cmp(a.name, b.name))
}

function computeDirectorySummary(fileList) {
  const counts = new Map()
  for (const file of fileList) {
    const slash = file.indexOf('/')
    const dir = slash === -1 ? '.' : file.slice(0, slash)
    counts.set(dir, (counts.get(dir) || 0) + 1)
  }
  return [...counts.entries()]
    .map(([dir, count]) => ({ dir, count }))
    .sort((a, b) => b.count - a.count || cmp(a.dir, b.dir))
}

function buildOutline({
  projectName, packageInfo, fileCount, truncated, maxFiles, skippedLarge, skippedSensitive,
  languages, entryPoints, keyFiles, externalDependencies, directories, components,
  edgeCount, dependencies,
}) {
  const lines = []
  let used = 0
  let cut = false
  const push = (line = '') => {
    if (cut) return
    const clean = line.length > 360 ? `${line.slice(0, 357)}...` : line
    if (used + clean.length + 1 > OUTLINE_LIMIT - 16) {
      cut = true
      return
    }
    lines.push(clean)
    used += clean.length + 1
  }
  const omitted = (shown, total, unit) => {
    if (total > shown) push(`- …其余 ${total - shown} ${unit}省略`)
  }

  push(`# 项目索引：${projectName}`)
  push('')
  push('## 概览')
  push(`- 项目名：${projectName}`)
  if (packageInfo?.version) push(`- 版本：${packageInfo.version}`)
  push(`- 索引文件：${fileCount} 个${truncated ? `（已截断，达到 maxFiles=${maxFiles} 上限）` : '（未截断）'}`)
  if (skippedLarge > 0) push(`- 超大文件：${skippedLarge} 个（超过单文件上限，仅记录完整内容 hash 与元数据，不解析内容）`)
  if (skippedSensitive > 0) push(`- 已排除敏感或不可缓存条目：${skippedSensitive} 个（不读取/不索引内容，路径不写入缓存）`)
  const shownLanguages = languages.slice(0, 12)
  const langText = shownLanguages.length
    ? shownLanguages.map((l) => `${l.name} ${l.count}（${l.percent}%）`).join('、') + (languages.length > 12 ? ` 等 ${languages.length} 种` : '')
    : '无'
  push(`- 语言分布：${langText}`)
  push('')

  push('## 入口候选')
  if (entryPoints.length === 0) push('- 未识别到入口候选')
  for (const p of entryPoints.slice(0, 12)) push(`- ${p}`)
  omitted(12, entryPoints.length, '个入口')
  push('')

  push('## 核心文件')
  if (keyFiles.length === 0) push('- 无')
  for (const p of keyFiles) push(`- ${p}`)
  push('')

  push('## 外部依赖')
  if (externalDependencies.length === 0) push('- 无')
  for (const dep of externalDependencies.slice(0, 15)) {
    const ver = dep.version ? `@${dep.version}` : ''
    push(`- ${dep.name}${ver}（${dep.sources.join('、')}）`)
  }
  omitted(15, externalDependencies.length, '个外部依赖')
  push('')

  push('## 目录概览')
  if (directories.length === 0) push('- 无')
  for (const d of directories.slice(0, 10)) {
    push(`- ${d.dir === '.' ? '根目录' : `${d.dir}/`}：${d.count} 个文件`)
  }
  omitted(10, directories.length, '个目录')
  push('')

  push(`## 组件关系（${components.length}）`)
  if (components.length === 0) push('- 未检测到组件')
  for (const c of components.slice(0, 12)) push(`- 组件 ${c.name} → 文件 ${c.file}`)
  omitted(12, components.length, '个组件')
  push('')

  const edges = []
  for (const from of Object.keys(dependencies).sort(cmp)) {
    for (const to of dependencies[from]) edges.push([from, to])
  }
  push(`## 依赖边（${edgeCount}）`)
  if (edges.length === 0) push('- 无文件间依赖')
  for (const [from, to] of edges.slice(0, 24)) push(`- ${from} → ${to}`)
  omitted(24, edges.length, '条依赖边')

  let text = lines.join('\n')
  if (cut) {
    const marker = '\n…（提纲已截断）'
    const room = OUTLINE_LIMIT - marker.length
    if (text.length > room) text = text.slice(0, room)
    text += marker
  }
  if (text.length > OUTLINE_LIMIT) text = text.slice(0, OUTLINE_LIMIT)
  return text
}

/* -------------------------------------------------------------------------- */
/* 图、差异与失效                                                              */
/* -------------------------------------------------------------------------- */

function buildReverseMap(dependencies) {
  const reverseSets = Object.create(null)
  for (const from of Object.keys(dependencies || {})) {
    const deps = dependencies[from]
    if (!Array.isArray(deps)) continue
    for (const to of deps) {
      if (typeof to !== 'string') continue
      if (!reverseSets[to]) reverseSets[to] = new Set()
      reverseSets[to].add(from)
    }
  }
  const reverse = Object.create(null)
  for (const key of Object.keys(reverseSets).sort(cmp)) reverse[key] = [...reverseSets[key]].sort(cmp)
  return reverse
}

function normalizeAdjacency(raw) {
  const out = Object.create(null)
  if (!isPlainObject(raw)) return out
  for (const key of Object.keys(raw).sort(cmp)) {
    const value = raw[key]
    if (!Array.isArray(value)) continue
    const items = [...new Set(value.filter((v) => typeof v === 'string' && v.length > 0))].sort(cmp)
    if (items.length > 0) out[key.replace(/\\/g, '/')] = items
  }
  return out
}

function normalizeComponents(raw) {
  if (!Array.isArray(raw)) return []
  return dedupeComponents(raw.map((c) => (isPlainObject(c) ? { name: c.name, file: c.file } : null)))
}

function normalizeFingerprint(fp) {
  const out = {
    hash: typeof fp.hash === 'string' ? fp.hash : '',
    size: Number.isFinite(Number(fp.size)) ? Number(fp.size) : 0,
    mtimeMs: Number.isFinite(Number(fp.mtimeMs)) ? Number(fp.mtimeMs) : 0,
    binary: Boolean(fp.binary),
  }
  if (fp.skipped) out.skipped = true
  return out
}

function sameStringArray(a, b) {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameAdjacency(a, b) {
  const ak = Object.keys(a || {})
  const bk = Object.keys(b || {})
  if (ak.length !== bk.length) return false
  for (let i = 0; i < ak.length; i++) {
    if (ak[i] !== bk[i]) return false
    if (!sameStringArray(a[ak[i]] || [], b[bk[i]] || [])) return false
  }
  return true
}

function sameComponents(a, b) {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].file !== b[i].file) return false
  }
  return true
}

function graphsEqual(oldGraph, newAnalysis) {
  return sameAdjacency(oldGraph.dependencies, newAnalysis.dependencies)
    && sameAdjacency(oldGraph.externalImports, newAnalysis.externalImports)
    && sameComponents(oldGraph.components, newAnalysis.components)
}

function collectStructureAffected(oldGraph, newAnalysis) {
  const affected = new Set()
  for (const field of ['dependencies', 'externalImports']) {
    const oldMap = oldGraph[field] || {}
    const newMap = newAnalysis[field] || {}
    const keys = new Set([...Object.keys(oldMap), ...Object.keys(newMap)])
    for (const key of keys) {
      if (!sameStringArray(oldMap[key] || [], newMap[key] || [])) affected.add(key)
    }
  }
  const oldComps = new Map(oldGraph.components.map((c) => [`${c.name}\0${c.file}`, c]))
  const newComps = new Map(newAnalysis.components.map((c) => [`${c.name}\0${c.file}`, c]))
  for (const [key, c] of oldComps) if (!newComps.has(key)) affected.add(c.file)
  for (const [key, c] of newComps) if (!oldComps.has(key)) affected.add(c.file)
  return affected
}

function collectDependents(seeds, reverse) {
  const visited = new Set(seeds)
  const result = new Set()
  const queue = [...visited]
  for (let i = 0; i < queue.length; i++) {
    const deps = reverse[queue[i]]
    if (!deps) continue
    for (const dep of deps) {
      if (visited.has(dep)) continue
      visited.add(dep)
      result.add(dep)
      queue.push(dep)
    }
  }
  return result
}

function fingerprintEqual(prev, cur, rel, legacySha1) {
  if (prev.skipped || cur.skipped) {
    if (!prev.skipped || !cur.skipped || !prev.hash || !cur.hash) return false
    if (prev.hash === cur.hash) return true
    return prev.hash.length === 40 && legacySha1?.get(rel) === prev.hash
  }
  if (prev.hash === cur.hash) return true
  return prev.hash.length === 40 && legacySha1?.get(rel) === prev.hash
}

function diffFingerprints(prevFiles, nextFiles, legacySha1) {
  const modified = []
  const added = []
  const removed = []
  for (const rel of Object.keys(nextFiles)) {
    const prev = prevFiles[rel]
    if (!prev) added.push(rel)
    else if (!fingerprintEqual(prev, nextFiles[rel], rel, legacySha1)) modified.push(rel)
  }
  for (const rel of Object.keys(prevFiles)) {
    if (!Object.hasOwn(nextFiles, rel)) removed.push(rel)
  }
  modified.sort(cmp)
  added.sort(cmp)
  removed.sort(cmp)
  return { modified, added, removed }
}

function summarizePaths(paths) {
  const shown = paths.slice(0, 3).join('、')
  return paths.length > 3 ? `${shown} 等 ${paths.length} 个文件` : shown
}

function staleReasonOf(note, changePaths, structureAffected, affected) {
  if (note.files.length === 0) {
    const all = [...new Set([...changePaths, ...structureAffected])].sort(cmp)
    return all.length > 0
      ? `项目级摘要：项目文件或结构已变更（${summarizePaths(all)}）`
      : '项目级摘要：项目结构已变更'
  }
  const matched = note.files.filter((f) => affected.has(f)).sort(cmp)
  return `关联文件或依赖已变更：${summarizePaths(matched.length > 0 ? matched : note.files)}`
}

function publicNote(note) {
  return { id: note.id, text: note.text, files: [...note.files], createdAt: note.createdAt }
}

function normalizeLoadedNote(raw) {
  if (!isPlainObject(raw) || typeof raw.id !== 'string' || typeof raw.text !== 'string') return null
  const note = {
    id: raw.id,
    text: raw.text,
    files: Array.isArray(raw.files) ? raw.files.filter((f) => typeof f === 'string') : [],
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString(),
  }
  if (raw.stale) {
    note.stale = true
    note.staleAt = typeof raw.staleAt === 'string' ? raw.staleAt : ''
    note.staleReason = typeof raw.staleReason === 'string' ? raw.staleReason : ''
  }
  return note
}

function newNoteId(existingNotes) {
  const ids = new Set(existingNotes.map((n) => n.id))
  for (let i = 0; i < 8; i++) {
    const id = `n_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
    if (!ids.has(id)) return id
  }
  return `n_${Date.now().toString(36)}_${randomBytes(10).toString('hex')}`
}

function validateFilesInputShape(files) {
  if (files === undefined || files === null || typeof files === 'string') return
  if (!Array.isArray(files)) throw new Error('files 必须是字符串或数组')
  for (const item of files) {
    if (typeof item !== 'string') throw new Error('files 中的路径必须是字符串')
  }
}

function normalizeRequestedFiles(input, ctx) {
  const list = input === undefined || input === null ? [] : typeof input === 'string' ? [input] : input
  if (!Array.isArray(list)) throw new Error('files 必须是字符串或数组')
  const out = new Set()
  for (const item of list) {
    if (typeof item !== 'string') throw new Error('files 中的路径必须是字符串')
    const raw = item.trim()
    if (!raw) continue
    let rel
    if (path.isAbsolute(raw) || /^[A-Za-z]:[\\/]/.test(raw)) {
      const abs = path.resolve(raw)
      const relative = path.relative(ctx.root, abs)
      if (!relative) throw new Error(`文件路径不能是项目根目录：${item}`)
      if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error(`文件路径不在项目根目录内：${item}`)
      }
      rel = relative.split(path.sep).join('/')
    } else {
      rel = posix.normalize(raw.replace(/\\/g, '/'))
      if (!rel || rel === '.') continue
      if (rel === '..' || rel.startsWith('../') || rel.startsWith('/')) {
        throw new Error(`文件路径不在项目根目录内：${item}`)
      }
    }
    const canonical = lookupFile(ctx.lookup, rel)
    const target = canonical || rel
    if (isSensitiveRelativePath(target) || containsSensitiveText(target) || ctx.sensitiveFiles?.has(target)) {
      throw new Error('文件属于敏感信息、凭据或不可缓存路径，已拒绝项目缓存请求')
    }
    out.add(target)
  }
  return [...out].sort(cmp)
}

function enqueueByStateDir(stateDir, task) {
  const previous = projectQueues.get(stateDir) || Promise.resolve()
  const run = previous.then(task, task)
  const tail = run.then(() => undefined, () => undefined)
  projectQueues.set(stateDir, tail)
  void tail.finally(() => {
    if (projectQueues.get(stateDir) === tail) projectQueues.delete(stateDir)
  })
  return run
}

async function acquireStateLock(stateDir) {
  await mkdir(stateDir, { recursive: true })
  const lockFile = path.join(stateDir, 'state.lock')
  const startedAt = Date.now()
  for (;;) {
    try {
      const handle = await open(lockFile, 'wx')
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8')
      } finally {
        await handle.close()
      }
      const heartbeat = setInterval(() => {
        const now = new Date()
        void utimes(lockFile, now, now).catch(() => {})
      }, LOCK_HEARTBEAT_MS)
      heartbeat.unref?.()
      return async () => {
        clearInterval(heartbeat)
        try {
          await unlink(lockFile)
        } catch {
          // 锁可能已被过期回收。
        }
      }
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      try {
        const lockStat = await stat(lockFile)
        if (Date.now() - lockStat.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockFile).catch(() => {})
          continue
        }
      } catch (statError) {
        if (statError?.code === 'ENOENT') continue
        throw statError
      }
      if (Date.now() - startedAt > LOCK_TIMEOUT_MS) {
        throw Object.assign(new Error('project cache lock timeout'), { code: 'ECACHELOCK' })
      }
      await new Promise((resolve) => setTimeout(resolve, 10 + Math.floor(Math.random() * 15)))
    }
  }
}

const projectQueues = new Map()

/* -------------------------------------------------------------------------- */
/* ProjectContextCache                                                         */
/* -------------------------------------------------------------------------- */

export class ProjectContextCache {
  constructor({ dshHome, config } = {}) {
    const home = typeof dshHome === 'string' && dshHome.trim()
      ? dshHome.trim()
      : (process.env.DSH_HOME || path.join(homedir(), '.dsh'))
    this.dshHome = path.resolve(home)
    this.config = resolveProjectConfig(config)
  }

  /** 每次校验磁盘 hash，返回最新项目上下文；文件无变化且非 force 时不重写磁盘。 */
  get(root, options = {}) {
    const force = Boolean(options && options.force)
    return this._exclusive(root, async (ctx) => (
      await this._getUnlocked(ctx, { force, tolerateSaveFailure: true })
    ).result)
  }

  status(root) {
    return this.get(root)
  }

  refresh(root) {
    return this.get(root, { force: true })
  }

  /** 可选遍历入口：等价于 get(root)。 */
  list(root) {
    return this.get(root)
  }

  dependents(root, files) {
    return this._exclusive(root, async (ctx) => {
      const { result, ctx: scan } = await this._getUnlocked(ctx, { force: false, tolerateSaveFailure: true })
      const normalized = normalizeRequestedFiles(files, scan)
      const requested = new Set(normalized)
      const directSet = new Set()
      for (const file of requested) {
        for (const dependent of scan.reverse[file] || []) {
          if (!requested.has(dependent)) directSet.add(dependent)
        }
      }
      const closure = collectDependents(requested, scan.reverse)
      const direct = [...directSet].sort(cmp)
      const transitive = [...closure].sort(cmp)
      const relevant = new Set([...requested, ...closure])
      const notes = result.notes.filter((note) => note.files.some((f) => relevant.has(f)))
      return {
        files: normalized,
        direct,
        transitive,
        changed: result.changed,
        invalidated: result.invalidated,
        notes,
        cachePersisted: result.cachePersisted,
        ...(result.warning ? { warning: result.warning } : {}),
      }
    })
  }

  remember(root, options = {}) {
    return this._exclusive(root, async (rootCtx) => {
      const opts = options && typeof options === 'object' ? options : {}
      const { text, files } = opts
      if (typeof text !== 'string') throw new Error('text 必须是非空字符串')
      const trimmed = text.trim()
      if (!trimmed) throw new Error('text 必须是非空字符串')
      if (trimmed.length > MAX_NOTE_TEXT) throw new Error(`text 超过 ${MAX_NOTE_TEXT} 字符上限`)
      if (containsSensitiveText(trimmed)) throw new Error('text 包含疑似凭据或敏感信息，已拒绝写入项目缓存')
      validateFilesInputShape(files)

      const { result, ctx, state, canPersist } = await this._getUnlocked(rootCtx, { force: false, deferSave: true })
      const normalizedFiles = normalizeRequestedFiles(files, ctx)
      await this._validateRememberFiles(ctx, normalizedFiles)
      const id = newNoteId(state.notes)
      const createdAt = new Date().toISOString()
      const note = { id, text: trimmed, files: normalizedFiles, createdAt }
      state.notes.push(note)
      state.updatedAt = createdAt
      await this._saveState(ctx.stateFile, state, canPersist)
      await this._pruneCaches(ctx.projectId)

      const activeNotes = state.notes.filter((n) => !n.stale).map(publicNote)
      const staleNotes = state.notes.filter((n) => n.stale).length
      const linkedDependents = normalizedFiles.length === 0
        ? []
        : [...collectDependents(new Set(normalizedFiles), ctx.reverse)].sort(cmp)
      return {
        note: publicNote(note),
        notes: activeNotes,
        linkedDependents,
        stats: { ...result.stats, activeNotes: activeNotes.length, staleNotes },
        invalidated: result.invalidated,
        cachePersisted: true,
      }
    })
  }

  forget(root, id) {
    return this._exclusive(root, async (rootCtx) => {
      const { result, ctx, state, canPersist, mustWrite: stateNeedsSave } = await this._getUnlocked(rootCtx, { force: false, deferSave: true })
      let removed = 0
      if (typeof id === 'string' && id.trim()) {
        const key = id.trim()
        let index = state.notes.findIndex((n) => n.id === key)
        if (index === -1) {
          const matches = []
          for (let i = 0; i < state.notes.length; i++) {
            if (state.notes[i].id.startsWith(key)) matches.push(i)
          }
          if (matches.length === 1) index = matches[0]
        }
        if (index >= 0) {
          state.notes.splice(index, 1)
          removed = 1
          state.updatedAt = new Date().toISOString()
        }
      }
      if (removed > 0 || (stateNeedsSave && canPersist)) {
        await this._saveState(ctx.stateFile, state, canPersist)
        await this._pruneCaches(ctx.projectId)
      }
      return {
        removed,
        notes: state.notes.filter((n) => !n.stale).map(publicNote),
        staleNotes: state.notes.filter((n) => n.stale).length,
        cachePersisted: removed > 0 || (stateNeedsSave && canPersist) ? true : result.cachePersisted,
      }
    })
  }

  _exclusive(root, task) {
    return this._resolveContext(root).then((baseCtx) => (
      enqueueByStateDir(baseCtx.stateDir, async () => {
        let releaseLock = null
        let lockOk = true
        try {
          releaseLock = await acquireStateLock(baseCtx.stateDir)
        } catch {
          // 缓存目录不可写/不可建锁时，读操作仍可降级为纯内存结果。
          lockOk = false
        }
        try {
          return await task({ ...baseCtx, lockOk })
        } finally {
          if (releaseLock) await releaseLock()
        }
      })
    ))
  }

  async _resolveContext(root) {
    const realRoot = await resolveRootDirectory(root)
    const projectId = sha1(normalizeRootKey(realRoot))
    const stateDir = path.join(this.dshHome, 'frugal-projects', projectId)
    return { root: realRoot, projectId, stateDir, stateFile: path.join(stateDir, 'state.json') }
  }

  async _loadState(stateFile, projectId, root) {
    let text
    try {
      text = await readFile(stateFile, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return { state: null, firstVisit: true, canSave: true, sanitized: false, recovered: false }
      }
      // 读取失败不等于缓存不存在：保留原文件，本次只在内存中计算结果。
      return { state: null, firstVisit: true, canSave: false, sanitized: false, recovered: false }
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch {
      return { state: null, firstVisit: true, canSave: true, sanitized: false, recovered: true }
    }
    if (
      !isPlainObject(raw)
      || raw.version !== STATE_VERSION
      || raw.projectId !== projectId
      || typeof raw.root !== 'string'
      || normalizeRootKey(raw.root) !== normalizeRootKey(root)
    ) {
      return { state: null, firstVisit: true, canSave: true, sanitized: false, recovered: true }
    }

    let sanitized = false
    const files = {}
    if (isPlainObject(raw.files)) {
      for (const originalRel of Object.keys(raw.files).sort(cmp)) {
        const rel = originalRel.replace(/\\/g, '/')
        const fp = raw.files[originalRel]
        if (!isPlainObject(fp) || !isSafeRelPath(rel) || isSensitiveRelativePath(rel)) {
          sanitized = true
          continue
        }
        files[rel] = normalizeFingerprint(fp)
      }
    }
    const rawGraph = isPlainObject(raw.graph) ? raw.graph : {}
    const sanitizeMap = (input) => {
      const out = Object.create(null)
      for (const rawKey of Object.keys(input).sort(cmp)) {
        const key = rawKey.replace(/\\/g, '/')
        if (!isSafeRelPath(key) || isSensitiveRelativePath(key)) {
          sanitized = true
          continue
        }
        const values = []
        for (const rawValue of input[rawKey]) {
          const value = rawValue.replace(/\\/g, '/')
          if (!isSafeRelPath(value) || isSensitiveRelativePath(value)) {
            sanitized = true
            continue
          }
          values.push(value)
        }
        if (values.length > 0) out[key] = [...new Set(values)].sort(cmp)
        else sanitized = true
      }
      return out
    }
    const graph = {
      dependencies: sanitizeMap(normalizeAdjacency(rawGraph.dependencies)),
      externalImports: sanitizeMap(normalizeAdjacency(rawGraph.externalImports)),
      components: normalizeComponents(rawGraph.components).filter((c) => {
        const ok = typeof c.name === 'string' && typeof c.file === 'string'
          && isSafeRelPath(c.file) && !isSensitiveRelativePath(c.file)
        if (!ok) sanitized = true
        return ok
      }),
    }
    const notes = []
    if (Array.isArray(raw.notes)) {
      for (const item of raw.notes) {
        const note = normalizeLoadedNote(item)
        if (!note || note.text.length > MAX_NOTE_TEXT || containsSensitiveText(note.text)) {
          sanitized = true
          continue
        }
        const safeFiles = []
        for (const rawFile of note.files) {
          const file = rawFile.replace(/\\/g, '/')
          if (!isSafeRelPath(file) || isSensitiveRelativePath(file) || containsSensitiveText(file)) {
            sanitized = true
            continue
          }
          if (!safeFiles.includes(file)) safeFiles.push(file)
        }
        if (safeFiles.length !== note.files.length) {
          sanitized = true
          note.files = safeFiles
        }
        notes.push(note)
      }
    } else if (raw.notes !== undefined) {
      sanitized = true
    }
    return {
      state: {
        version: STATE_VERSION,
        projectId,
        root,
        generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
        files,
        graph,
        notes,
      },
      firstVisit: false,
      canSave: true,
      sanitized,
      recovered: false,
    }
  }

  async _saveState(stateFile, state, canPersist = true) {
    if (!canPersist) {
      throw Object.assign(new Error('项目上下文缓存当前不可写；未保存任何知识或索引变更'), { code: 'ECACHEUNAVAILABLE' })
    }
    await mkdir(path.dirname(stateFile), { recursive: true })
    const tmp = `${stateFile}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    try {
      await writeFile(tmp, JSON.stringify(state), 'utf8')
      await rename(tmp, stateFile)
    } catch (error) {
      try {
        await unlink(tmp)
      } catch {
        // 临时文件可能尚未创建或已被 rename。
      }
      throw error
    }
  }

  async _validateRememberFiles(ctx, normalized) {
    for (const rel of normalized) {
      if (ctx.fileSet.has(rel)) continue
      if (isSensitiveRelativePath(rel) || containsSensitiveText(rel) || ctx.sensitiveFiles?.has(rel)) {
        throw new Error('关联文件属于敏感信息或不可缓存路径，已拒绝写入项目缓存')
      }
      let exists = false
      try {
        await lstat(path.join(ctx.root, ...rel.split('/')))
        exists = true
      } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
          throw new Error('无法确认关联文件是否安全可缓存，已拒绝写入项目缓存')
        }
      }
      if (exists) {
        throw new Error('关联文件不在当前可缓存的项目索引中（可能是敏感文件、忽略目录、符号链接、越界或超过索引上限），已拒绝写入项目缓存')
      }
    }
  }

  async _pruneCaches(currentProjectId) {
    const { maxProjects, retentionDays } = this.config
    if (maxProjects === 0 && retentionDays === 0) return 0
    const base = path.join(this.dshHome, 'frugal-projects')
    let entries
    try {
      entries = await readdir(base, { withFileTypes: true })
    } catch {
      return 0
    }
    const now = Date.now()
    const candidates = []
    let total = 1
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === currentProjectId || !/^[0-9a-f]{40}$/.test(entry.name)) continue
      const dir = path.join(base, entry.name)
      const stateFile = path.join(dir, 'state.json')
      let st
      try {
        st = await lstat(stateFile)
      } catch {
        continue
      }
      if (!st.isFile()) continue
      total++
      let protectedEntry = false
      try {
        const raw = JSON.parse(await readFile(stateFile, 'utf8'))
        protectedEntry = isPlainObject(raw) && Array.isArray(raw.notes)
          && raw.notes.some((note) => isPlainObject(note) && !note.stale)
      } catch {
        // 损坏/不可读的缓存不是有效知识，可以按 LRU /过期回收。
      }
      candidates.push({ dir, lastUsed: st.mtimeMs, protectedEntry })
    }
    candidates.sort((a, b) => a.lastUsed - b.lastUsed || cmp(a.dir, b.dir))
    let removed = 0
    for (const item of candidates) {
      const expired = retentionDays > 0 && now - item.lastUsed > retentionDays * 86400000
      const overCapacity = maxProjects > 0 && total > maxProjects
      if ((!expired && !overCapacity) || item.protectedEntry) continue
      try {
        const lockStat = await lstat(path.join(item.dir, 'state.lock'))
        if (now - lockStat.mtimeMs < LOCK_STALE_MS) continue
      } catch {
        // 没有活动锁文件时可回收。
      }
      try {
        await rm(item.dir, { recursive: true, force: true })
        total--
        removed++
      } catch {
        // 其他进程占用或权限不足：留给下次维护，不影响当前读取。
      }
    }
    return removed
  }

  async _getUnlocked(ctx, { force, tolerateSaveFailure = false, deferSave = false }) {
    const config = this.config
    const loaded = await this._loadState(ctx.stateFile, ctx.projectId, ctx.root)
    const oldState = loaded.state
    const firstVisit = loaded.firstVisit
    let canPersist = ctx.lockOk !== false && loaded.canSave

    const { paths, truncated, excludedSensitive } = await collectProjectPaths(ctx.root, config)
    const fingerprints = {}
    const rawByFile = new Map()
    const rawComponents = []
    let packageRaw = null
    let skippedLarge = 0
    let skippedSensitive = excludedSensitive
    const sensitiveFiles = new Set()
    const legacySha1 = new Map()

    for (const rel of paths) {
      if (isSensitiveRelativePath(rel)) {
        skippedSensitive++
        continue
      }
      const abs = path.join(ctx.root, ...rel.split('/'))
      let st
      try {
        st = await lstat(abs)
      } catch {
        continue
      }
      if (!st.isFile()) continue

      if (st.size > config.maxFileBytes) {
        const large = await hashLargeFile(abs, st.size)
        if (!large) continue
        if (!large.binary && large.sensitive) {
          sensitiveFiles.add(rel)
          skippedSensitive++
          continue
        }
        fingerprints[rel] = { hash: large.hash, size: large.size, mtimeMs: st.mtimeMs, binary: large.binary, skipped: true }
        skippedLarge++
        continue
      }
      let buf
      try {
        buf = await readFile(abs)
      } catch {
        continue
      }
      if (buf.length > config.maxFileBytes) {
        fingerprints[rel] = { hash: sha256(buf), size: buf.length, mtimeMs: st.mtimeMs, binary: isBinaryBuffer(buf), skipped: true }
        skippedLarge++
        continue
      }
      const binary = isBinaryBuffer(buf)
      const text = binary ? '' : buf.toString('utf8')
      if (!binary && containsSensitiveText(text)) {
        sensitiveFiles.add(rel)
        skippedSensitive++
        continue
      }
      const prevHash = oldState?.files?.[rel]?.hash
      if (typeof prevHash === 'string' && prevHash.length === 40) legacySha1.set(rel, sha1(buf))
      const hash = sha256(buf)
      fingerprints[rel] = { hash, size: buf.length, mtimeMs: st.mtimeMs, binary }
      if (binary) continue

      const ext = posix.extname(rel).toLowerCase()
      if (rel === 'package.json') {
        const parsed = parsePackageJson(text)
        if (parsed) packageRaw = parsed
      }
      if (JS_TS_EXTS.has(ext)) {
        rawByFile.set(rel, { kind: 'js', specs: extractJsImports(text) })
        for (const name of detectComponentNames(text)) rawComponents.push({ name, file: rel })
      } else if (SFC_EXTS.has(ext)) {
        rawComponents.push({ name: posix.basename(rel, ext), file: rel })
        rawByFile.set(rel, { kind: 'js', specs: extractJsImports(text) })
      } else if (CSS_EXTS.has(ext)) {
        rawByFile.set(rel, { kind: 'css', specs: extractCssImports(text) })
      } else if (HTML_EXTS.has(ext)) {
        rawByFile.set(rel, { kind: 'html', specs: extractHtmlRefs(text) })
      } else if (PY_EXTS.has(ext)) {
        rawByFile.set(rel, { kind: 'py', imports: extractPythonImports(text) })
      }
    }

    const fileList = Object.keys(fingerprints)
    const fileSet = new Set(fileList)
    const lookup = buildLookup(fileList)

    const dependencies = Object.create(null)
    const externalImports = Object.create(null)
    const reverseSets = Object.create(null)
    let edgeCount = 0

    for (const rel of [...rawByFile.keys()].sort(cmp)) {
      const info = rawByFile.get(rel)
      const deps = new Set()
      const externals = new Set()
      if (info.kind === 'py') {
        for (const imp of info.imports) {
          const resolved = resolvePythonImport(rel, imp, lookup)
          for (const d of resolved.deps) {
            if (d !== rel) deps.add(d)
          }
          for (const e of resolved.externals) externals.add(e)
        }
      } else {
        for (const spec of info.specs) {
          if (info.kind === 'js') {
            if (isRelativeSpec(spec)) {
              const found = resolveRelativeFile(rel, spec, 'js', lookup)
              if (found && found !== rel) deps.add(found)
            } else {
              const name = normalizeExternalSpecifier(spec)
              if (name) externals.add(name)
            }
          } else if (info.kind === 'css') {
            if (isRelativeSpec(spec)) {
              const found = resolveRelativeFile(rel, spec, 'css', lookup)
              if (found && found !== rel) deps.add(found)
            } else if (!isIgnoredUrlOrHash(spec)) {
              const name = normalizeExternalSpecifier(spec)
              if (name) externals.add(name)
            }
          } else if (info.kind === 'html') {
            if (!isIgnoredUrlOrHash(spec)) {
              const found = resolveRelativeFile(rel, spec, 'html', lookup)
              if (found && found !== rel) deps.add(found)
            }
          }
        }
      }
      if (deps.size > 0) {
        const arr = [...deps].sort(cmp)
        dependencies[rel] = arr
        edgeCount += arr.length
        for (const target of arr) {
          if (!reverseSets[target]) reverseSets[target] = new Set()
          reverseSets[target].add(rel)
        }
      }
      if (externals.size > 0) externalImports[rel] = [...externals].sort(cmp)
    }

    const reverse = Object.create(null)
    for (const target of Object.keys(reverseSets).sort(cmp)) reverse[target] = [...reverseSets[target]].sort(cmp)

    const components = dedupeComponents(rawComponents)
    const packageInfo = buildPackageInfo(packageRaw)
    const manifestDeps = collectManifestDependencies(packageRaw)
    const externalMap = new Map()
    for (const [name, version] of manifestDeps) {
      externalMap.set(name, {
        name,
        ...(version !== undefined ? { version } : {}),
        sources: ['manifest'],
      })
    }
    for (const rel of Object.keys(externalImports).sort(cmp)) {
      for (const name of externalImports[rel]) {
        const existing = externalMap.get(name)
        if (existing) {
          if (!existing.sources.includes('imports')) existing.sources.push('imports')
        } else {
          externalMap.set(name, { name, sources: ['imports'] })
        }
      }
    }
    const externalDependencies = [...externalMap.values()]
      .sort((a, b) => cmp(a.name, b.name))
      .map((dep) => ({
        name: dep.name,
        ...(dep.version !== undefined ? { version: dep.version } : {}),
        sources: dep.sources.includes('manifest') && dep.sources.includes('imports')
          ? ['manifest', 'imports']
          : [...dep.sources],
      }))

    const entryPoints = computeEntryPoints(packageRaw, lookup)
    const keyFiles = computeKeyFiles(fileList, entryPoints, reverse, components)
    const languages = computeLanguages(fileList)
    const directories = computeDirectorySummary(fileList)
    const projectName = packageInfo?.name || path.basename(ctx.root) || ctx.root
    const outline = buildOutline({
      projectName,
      packageInfo,
      fileCount: fileList.length,
      truncated,
      maxFiles: config.maxFiles,
      skippedLarge,
      skippedSensitive,
      languages,
      entryPoints,
      keyFiles,
      externalDependencies,
      directories,
      components,
      edgeCount,
      dependencies,
    })

    const analysis = {
      dependencies,
      reverse,
      externalImports,
      components,
      entryPoints,
      keyFiles,
      externalDependencies,
      packageInfo,
      outline,
      truncated,
    }

    const prevFiles = oldState ? oldState.files : {}
    const diff = diffFingerprints(prevFiles, fingerprints, legacySha1)
    const changePaths = new Set([...diff.modified, ...diff.added, ...diff.removed])
    const graphChanged = oldState !== null && !graphsEqual(oldState.graph, analysis)
    const structureAffected = graphChanged && oldState !== null
      ? collectStructureAffected(oldState.graph, analysis)
      : new Set()

    const affected = new Set(changePaths)
    if (oldState !== null) {
      const oldReverse = buildReverseMap(oldState.graph.dependencies)
      if (changePaths.size > 0) {
        for (const f of collectDependents(changePaths, oldReverse)) affected.add(f)
        for (const f of collectDependents(changePaths, reverse)) affected.add(f)
      }
      if (structureAffected.size > 0) {
        for (const f of structureAffected) affected.add(f)
        for (const f of collectDependents(structureAffected, oldReverse)) affected.add(f)
        for (const f of collectDependents(structureAffected, reverse)) affected.add(f)
      }
    }

    const anyChange = changePaths.size > 0 || graphChanged
    const now = new Date().toISOString()
    const invalidated = []
    const updatedNotes = []
    for (const note of oldState ? oldState.notes : []) {
      const next = { ...note, files: [...note.files] }
      const blockedFile = note.files.some((f) => isSensitiveRelativePath(f) || containsSensitiveText(f) || sensitiveFiles.has(f))
      if (!note.stale && (anyChange || blockedFile)) {
        const shouldStale = blockedFile || note.files.length === 0 || note.files.some((f) => affected.has(f))
        if (shouldStale) {
          const staleReason = blockedFile
            ? '关联文件包含敏感信息或属于不可缓存路径，摘要已失效'
            : staleReasonOf(note, changePaths, structureAffected, affected)
          next.stale = true
          next.staleAt = now
          next.staleReason = staleReason
          invalidated.push({ id: note.id, text: note.text, files: blockedFile ? [] : [...note.files], staleReason })
        }
      }
      updatedNotes.push(next)
    }

    const refreshed = firstVisit || force || anyChange
    const migrationRewrite = oldState !== null && Object.values(prevFiles).some((fp) => (
      fp.hash.length === 40 || (fp.skipped && !fp.hash)
    ))
    const mustWrite = refreshed || migrationRewrite || loaded.sanitized
    const activeNotes = updatedNotes.filter((n) => !n.stale).map(publicNote)
    const staleNoteCount = updatedNotes.filter((n) => n.stale).length
    const isPublicChange = (rel) => !isSensitiveRelativePath(rel) && !containsSensitiveText(rel) && !sensitiveFiles.has(rel)
    const publicModified = diff.modified.filter(isPublicChange)
    const publicAdded = diff.added.filter(isPublicChange)
    const publicRemoved = diff.removed.filter(isPublicChange)
    const changed = {
      modified: publicModified.slice(0, CHANGED_LIMIT),
      added: publicAdded.slice(0, CHANGED_LIMIT),
      removed: publicRemoved.slice(0, CHANGED_LIMIT),
      counts: {
        modified: publicModified.length,
        added: publicAdded.length,
        removed: publicRemoved.length,
      },
    }
    const stats = {
      files: fileList.length,
      indexed: fileList.length - skippedLarge,
      edges: edgeCount,
      components: components.length,
      activeNotes: activeNotes.length,
      staleNotes: staleNoteCount,
      externalDependencies: externalDependencies.length,
      skippedLarge,
      skippedSensitive,
      truncated,
    }
    const state = {
      version: STATE_VERSION,
      hashAlgorithm: FILE_HASH_ALGO,
      projectId: ctx.projectId,
      root: ctx.root,
      generatedAt: (oldState && oldState.generatedAt) || now,
      updatedAt: mustWrite ? now : ((oldState && oldState.updatedAt) || now),
      files: fingerprints,
      graph: {
        dependencies,
        reverse,
        externalImports,
        components,
        entryPoints,
        keyFiles,
        externalDependencies,
        packageInfo,
        outline,
        truncated,
      },
      notes: updatedNotes,
    }
    let cachePersisted = oldState !== null && loaded.canSave
    let warning = ''
    if (!deferSave && mustWrite) {
      try {
        await this._saveState(ctx.stateFile, state, canPersist)
        await this._pruneCaches(ctx.projectId)
        cachePersisted = true
      } catch (error) {
        cachePersisted = false
        if (!tolerateSaveFailure) throw error
        warning = '缓存状态暂时无法写入；本次仅返回按当前磁盘实时扫描的结果，未改动磁盘上的旧缓存。'
      }
    } else if (deferSave) {
      cachePersisted = canPersist
    }

    const result = {
      root: ctx.root,
      projectId: ctx.projectId,
      firstVisit,
      refreshed,
      invalidated,
      changed,
      outline,
      entryPoints,
      keyFiles,
      components,
      externalDependencies,
      packageInfo,
      notes: activeNotes,
      staleNotes: staleNoteCount,
      stats,
      truncated,
      cachePersisted,
      ...(warning ? { warning } : {}),
    }
    return {
      result,
      state,
      canPersist,
      mustWrite,
      ctx: { ...ctx, reverse, dependencies, fileSet, lookup, sensitiveFiles },
    }
  }
}
