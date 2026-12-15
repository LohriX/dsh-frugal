import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, unlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DEFAULT_PROJECT_CONFIG, ProjectContextCache, resolveProjectConfig } from '../lib/project-cache.js'

const tempDirs = []
after(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
})

async function tempDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function put(root, rel, content) {
  const abs = path.join(root, ...rel.split('/'))
  await mkdir(path.dirname(abs), { recursive: true })
  await writeFile(abs, content)
  return abs
}

function sha1Hex(data) {
  return createHash('sha1').update(data).digest('hex')
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

function projectIdFor(realRoot) {
  let key = realRoot.replace(/\\/g, '/')
  if (process.platform === 'win32') key = key.toLowerCase()
  return sha1Hex(key)
}

function stateFileFor(dshHome, realRoot) {
  return path.join(dshHome, 'frugal-projects', projectIdFor(realRoot), 'state.json')
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function uniquePrefix(id, allIds) {
  for (let len = 1; len < id.length; len++) {
    const prefix = id.slice(0, len)
    if (allIds.every((other) => other === id || !other.startsWith(prefix))) return prefix
  }
  return id
}

function fixtureFiles() {
  const pkg = {
    name: 'demo-project',
    version: '1.0.0',
    main: 'src/index.js',
    scripts: { start: 'node src/index.js', test: 'node --test' },
    dependencies: { react: '^18.2.0' },
    devDependencies: { vite: '^5.0.0' },
    peerDependencies: { react: '^18.0.0' },
  }
  return {
    'package.json': JSON.stringify(pkg, null, 2),
    'index.html': [
      '<!doctype html>',
      '<html>',
      '<head><link rel="stylesheet" href="./src/styles.css"></head>',
      '<body><script type="module" src="./src/index.js"></script></body>',
      '</html>',
      '',
    ].join('\n'),
    'src/index.js': [
      "import React from 'react'",
      "import { format } from './utils.js'",
      "import App from './App.jsx'",
      "import './styles.css'",
      "export { helper } from './reexport.js'",
      "const lazy = () => import('./lazy.js')",
      "const cjs = require('./legacy.cjs')",
      'export default function start() {',
      '  return { React, App, format, lazy, cjs }',
      '}',
      '',
    ].join('\n'),
    'src/utils.js': [
      "import pad from 'lodash/fp'",
      "import { helper } from '@scope/pkg/subpath'",
      'export function format(x) {',
      '  return helper(pad(x))',
      '}',
      '',
    ].join('\n'),
    'src/App.jsx': [
      "import { format } from './utils'",
      'export function App() { return <div>{format(1)}</div> }',
      'export const Header = () => <header />',
      'class Footer {}',
      'async function Loader() { return null }',
      'export let Sidebar = () => null',
      '',
    ].join('\n'),
    'src/Button.vue': [
      '<script setup>',
      "import { format } from './utils'",
      '</script>',
      '<template>',
      '  <button>{{ format(1) }}</button>',
      '</template>',
      '',
    ].join('\n'),
    'src/styles.css': '@import "./theme.css";\nbody { color: #222; }\n',
    'src/theme.css': 'body { margin: 0; }\n',
    'src/cli.js': ["import start from './index.js'", 'start()', ''].join('\n'),
    'src/reexport.js': 'export const helper = (value) => value\n',
    'src/lazy.js': "export default function load() { return 'lazy' }\n",
    'src/legacy.cjs': 'module.exports = 42\n',
    'src/cycle-a.js': "import './cycle-b.js'\n",
    'src/cycle-b.js': "import './cycle-a.js'\n",
    'pkg/__init__.py': '# package marker\n',
    'pkg/a.py': [
      'from .b import thing',
      'import os',
      'from requests import get',
      '',
      'def run():',
      '    return thing, os.name, get',
      '',
    ].join('\n'),
    'pkg/b.py': [
      'from . import a',
      'import json',
      '',
      'VALUE = 1',
      '',
    ].join('\n'),
  }
}

async function createFixture(options = {}) {
  const base = await tempDir('dsh-frugal-pcase-')
  const root = path.join(base, 'project')
  const dshHome = path.join(base, 'dsh-home')
  await mkdir(root, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  for (const [rel, content] of Object.entries(fixtureFiles())) await put(root, rel, content)

  // 应被默认 ignoreDirs 忽略的文件：如果被误索引会污染统计/外部依赖/组件/outline。
  await put(root, 'node_modules/dep/index.js', "import x from 'should-not-exist-pkg'\nexport function IgnoredDep() {}\n")
  await put(root, '.git/config', '[core]\n')
  await put(root, 'dist/bundle.js', "import './nope'\nexport function IgnoredComp() {}\n")
  await put(root, '.dsh/cache.js', 'const IgnoredCache = 1\n')

  const cache = new ProjectContextCache({ dshHome, config: options.config })
  return { base, root, realRoot: await realpath(root), dshHome, cache }
}

test('resolveProjectConfig / DEFAULT_PROJECT_CONFIG 默认值、克隆与 clamp', () => {
  assert.deepEqual(DEFAULT_PROJECT_CONFIG, {
    enabled: true,
    maxFiles: 3000,
    maxFileBytes: 524288,
    maxDepth: 12,
    ignoreDirs: [
      'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', 'dist', 'build', 'out', 'coverage',
      '.cache', '.dsh', 'target', 'vendor', '__pycache__', '.venv', 'venv',
    ],
    maxProjects: 64,
    retentionDays: 30,
  })

  const defaults = resolveProjectConfig()
  assert.deepEqual(defaults, DEFAULT_PROJECT_CONFIG)
  assert.notEqual(defaults, DEFAULT_PROJECT_CONFIG)
  assert.notEqual(defaults.ignoreDirs, DEFAULT_PROJECT_CONFIG.ignoreDirs)
  defaults.ignoreDirs.push('mutated')
  assert.equal(DEFAULT_PROJECT_CONFIG.ignoreDirs.includes('mutated'), false)

  assert.deepEqual(resolveProjectConfig({ maxFiles: 0, maxFileBytes: 999999999, maxDepth: 0, ignoreDirs: ' foo, bar,foo , , ' }), {
    enabled: true,
    maxFiles: 1,
    maxFileBytes: 10485760,
    maxDepth: 1,
    ignoreDirs: ['foo', 'bar'],
    maxProjects: 64,
    retentionDays: 30,
  })

  assert.deepEqual(resolveProjectConfig({ enabled: false, maxFiles: 999999, maxFileBytes: 0, maxDepth: 100 }), {
    enabled: false,
    maxFiles: 20000,
    maxFileBytes: 1024,
    maxDepth: 64,
    ignoreDirs: [...DEFAULT_PROJECT_CONFIG.ignoreDirs],
    maxProjects: 64,
    retentionDays: 30,
  })

  const rounded = resolveProjectConfig({ maxFiles: 10.9, maxFileBytes: 2048.7, maxDepth: '7.8' })
  assert.equal(rounded.maxFiles, 10)
  assert.equal(rounded.maxFileBytes, 2048)
  assert.equal(rounded.maxDepth, 7)

  const bad = resolveProjectConfig({ maxFiles: 'not-a-number', maxFileBytes: NaN, maxDepth: Infinity, ignoreDirs: [] })
  assert.equal(bad.maxFiles, 3000)
  assert.equal(bad.maxFileBytes, 524288)
  assert.equal(bad.maxDepth, 12)
  assert.deepEqual(bad.ignoreDirs, DEFAULT_PROJECT_CONFIG.ignoreDirs)
  assert.equal(bad.maxProjects, 64)
  assert.equal(bad.retentionDays, 30)

  const maintenance = resolveProjectConfig({ maxProjects: -5, retentionDays: 999999 })
  assert.equal(maintenance.maxProjects, 0)
  assert.equal(maintenance.retentionDays, 3650)
  assert.deepEqual(resolveProjectConfig({ maxProjects: 1001, retentionDays: '0' }), {
    ...resolveProjectConfig({}),
    maxProjects: 1000,
    retentionDays: 0,
  })

  // 传入数组可覆盖默认；空数组/空白字符串回退默认。
  assert.deepEqual(resolveProjectConfig({ ignoreDirs: ['custom', 'custom'] }).ignoreDirs, ['custom'])
  assert.deepEqual(resolveProjectConfig({ ignoreDirs: ['  ', ''] }).ignoreDirs, DEFAULT_PROJECT_CONFIG.ignoreDirs)
  assert.deepEqual(resolveProjectConfig({ ignoreDirs: ' , ' }).ignoreDirs, DEFAULT_PROJECT_CONFIG.ignoreDirs)
  assert.deepEqual(resolveProjectConfig({ ignoreDirs: ['custom'] }).ignoreDirs, ['custom'])
})

test('首次索引：目录、入口、核心文件、组件、依赖边、外部依赖、忽略目录与持久化', async () => {
  const { root, realRoot, dshHome, cache } = await createFixture()
  const r = await cache.get(root)

  assert.equal(r.root, realRoot)
  assert.match(r.projectId, /^[0-9a-f]{40}$/)
  assert.equal(r.projectId, projectIdFor(realRoot))
  assert.equal(r.firstVisit, true)
  assert.equal(r.refreshed, true)
  assert.deepEqual(r.invalidated, [])
  assert.deepEqual(r.changed, {
    modified: [],
    added: [
      'index.html', 'package.json', 'pkg/__init__.py', 'pkg/a.py', 'pkg/b.py',
      'src/App.jsx', 'src/Button.vue', 'src/cli.js', 'src/cycle-a.js', 'src/cycle-b.js',
      'src/index.js', 'src/lazy.js', 'src/legacy.cjs', 'src/reexport.js', 'src/styles.css',
      'src/theme.css', 'src/utils.js',
    ],
    removed: [],
    counts: { modified: 0, added: 17, removed: 0 },
  })

  // 入口：package.json main + 根/src 下的 index/main/app/server/cli 基名启发式。
  assert.deepEqual(r.entryPoints, ['src/index.js', 'index.html', 'src/cli.js'])
  assert.ok(r.keyFiles.includes('src/index.js'))
  assert.ok(r.keyFiles.includes('src/utils.js'))
  assert.ok(r.keyFiles.includes('src/App.jsx'))
  assert.ok(r.keyFiles.length <= 15)

  assert.deepEqual(r.components.map((c) => `${c.file}#${c.name}`), [
    'src/App.jsx#App',
    'src/App.jsx#Footer',
    'src/App.jsx#Header',
    'src/App.jsx#Loader',
    'src/App.jsx#Sidebar',
    'src/Button.vue#Button',
  ])

  const byName = Object.fromEntries(r.externalDependencies.map((d) => [d.name, d]))
  assert.deepEqual(Object.keys(byName).sort(), ['@scope/pkg', 'lodash', 'react', 'requests', 'vite'])
  assert.deepEqual(byName.react, { name: 'react', version: '^18.2.0', sources: ['manifest', 'imports'] })
  assert.deepEqual(byName.vite, { name: 'vite', version: '^5.0.0', sources: ['manifest'] })
  assert.deepEqual(byName.lodash, { name: 'lodash', sources: ['imports'] })
  assert.deepEqual(byName['@scope/pkg'], { name: '@scope/pkg', sources: ['imports'] })
  assert.deepEqual(byName.requests, { name: 'requests', sources: ['imports'] })
  assert.equal(byName['should-not-exist-pkg'], undefined)

  assert.deepEqual(r.packageInfo, {
    name: 'demo-project',
    version: '1.0.0',
    scripts: { start: 'node src/index.js', test: 'node --test' },
    dependencies: { react: '^18.2.0' },
  })

  assert.deepEqual(r.notes, [])
  assert.equal(r.staleNotes, 0)
  assert.equal(r.truncated, false)
  assert.deepEqual(r.stats, {
    files: 17,
    indexed: 17,
    edges: 16,
    components: 6,
    activeNotes: 0,
    staleNotes: 0,
    externalDependencies: 5,
    skippedLarge: 0,
    skippedSensitive: 2,
    truncated: false,
  })

  // 依赖查询（首次调用 get 之后无变化）覆盖 JS/TS/Python 解析与 HTML/CSS 边。
  const deps = await cache.dependents(root, 'src/utils.js')
  assert.deepEqual(deps.files, ['src/utils.js'])
  assert.deepEqual(deps.direct, ['src/App.jsx', 'src/Button.vue', 'src/index.js'])
  assert.deepEqual(deps.transitive, ['index.html', 'src/App.jsx', 'src/Button.vue', 'src/cli.js', 'src/index.js'])
  assert.deepEqual(deps.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(deps.invalidated, [])
  assert.deepEqual(deps.notes, [])

  // outline 是确定性的中文摘要，且不泄漏被忽略目录内容。
  assert.ok(r.outline.length > 0 && r.outline.length <= 6000)
  for (const needle of [
    'demo-project', '索引文件：17 个', '未截断', 'JavaScript', 'Python', '入口候选', 'src/index.js',
    'src/utils.js', 'react', 'lodash', '组件 App', 'src/App.jsx', '依赖边', 'src/index.js → src/utils.js',
  ]) {
    assert.ok(r.outline.includes(needle), `outline 缺少 ${needle}`)
  }
  for (const forbidden of ['node_modules', 'IgnoredComp', 'should-not-exist-pkg']) {
    assert.ok(!r.outline.includes(forbidden), `outline 不应包含 ${forbidden}`)
  }
  const again = await cache.get(root)
  assert.equal(again.outline, r.outline)
  assert.equal(again.refreshed, false)
  assert.equal(again.firstVisit, false)

  // 状态文件：<dshHome>/frugal-projects/<sha1(normalized real root)>/state.json
  const stateFile = stateFileFor(dshHome, realRoot)
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(state.version, 1)
  assert.equal(state.projectId, r.projectId)
  assert.equal(Object.keys(state.files).length, 17)
  assert.deepEqual(Object.keys(state.files), [...Object.keys(state.files)].sort())
  assert.equal(state.files['node_modules/dep/index.js'], undefined)
  assert.equal(state.files['.git/config'], undefined)
  assert.equal(state.files['dist/bundle.js'], undefined)
  assert.equal(state.files['.dsh/cache.js'], undefined)
  const utilsAbs = path.join(root, 'src', 'utils.js')
  assert.equal(state.hashAlgorithm, 'sha256')
  assert.equal(state.files['src/utils.js'].hash, sha256Hex(await readFile(utilsAbs)))
  assert.equal(state.files['src/utils.js'].binary, false)
  assert.ok(state.generatedAt && state.updatedAt)
  assert.equal(state.graph.outline, r.outline)
  assert.deepEqual(state.graph.dependencies['src/index.js'], [
    'src/App.jsx', 'src/lazy.js', 'src/legacy.cjs', 'src/reexport.js', 'src/styles.css', 'src/utils.js',
  ])
  assert.deepEqual(state.graph.dependencies['pkg/a.py'], ['pkg/b.py'])
  assert.deepEqual(state.graph.dependencies['src/styles.css'], ['src/theme.css'])
  assert.deepEqual(state.graph.externalImports['src/utils.js'], ['@scope/pkg', 'lodash'])

  // status 等同 get。
  const viaStatus = await cache.status(root)
  assert.equal(viaStatus.refreshed, false)
  assert.equal(viaStatus.projectId, r.projectId)
  assert.deepEqual(viaStatus.notes, r.notes)
  assert.equal(viaStatus.outline, r.outline)

  // 根目录错误必须清晰抛出。
  await assert.rejects(() => cache.get(path.join(root, 'missing-dir')), /不存在/)
  await assert.rejects(() => cache.get(path.join(root, 'package.json')), /不是目录/)
  await assert.rejects(() => cache.get(''), /无效/)
})

test('dependents：直接/传递、循环依赖去重、路径归一化，并在查询前自动刷新失效', async () => {
  const { root, cache } = await createFixture()
  await cache.get(root)

  const cycleA = await cache.dependents(root, 'src/cycle-a.js')
  assert.deepEqual(cycleA.files, ['src/cycle-a.js'])
  assert.deepEqual(cycleA.direct, ['src/cycle-b.js'])
  assert.deepEqual(cycleA.transitive, ['src/cycle-b.js'])

  const pyCycle = await cache.dependents(root, 'pkg/a.py')
  assert.deepEqual(pyCycle.direct, ['pkg/b.py'])
  assert.deepEqual(pyCycle.transitive, ['pkg/b.py'])

  // 绝对路径 + 反斜杠相对路径归一化到 POSIX 相对 key。
  const mixed = await cache.dependents(root, [path.join(root, 'src', 'App.jsx'), 'src\\cli.js'])
  assert.deepEqual(mixed.files, ['src/App.jsx', 'src/cli.js'])
  assert.deepEqual(mixed.direct, ['src/index.js'])
  assert.deepEqual(mixed.transitive, ['index.html', 'src/index.js'])

  if (process.platform === 'win32') {
    const cased = await cache.dependents(root, 'SRC\\UTILS.JS')
    assert.deepEqual(cased.files, ['src/utils.js'])
    assert.deepEqual(cased.direct, ['src/App.jsx', 'src/Button.vue', 'src/index.js'])
  }

  // 不在索引里的文件不报错。
  const unknown = await cache.dependents(root, 'src/unknown.js')
  assert.deepEqual(unknown.files, ['src/unknown.js'])
  assert.deepEqual(unknown.direct, [])
  assert.deepEqual(unknown.transitive, [])

  // 绝对路径必须在 root 内；相对路径不得越界。
  await assert.rejects(
    () => cache.dependents(root, path.join(path.dirname(root), 'outside.js')),
    /不在项目根目录/,
  )
  await assert.rejects(() => cache.dependents(root, '../outside.js'), /不在项目根目录/)

  const nUtils = (await cache.remember(root, { text: 'utils 摘要', files: 'src/utils.js' })).note
  const nApp = (await cache.remember(root, { text: 'App 摘要', files: 'src/App.jsx' })).note
  const nCli = (await cache.remember(root, { text: 'cli 摘要', files: 'src/cli.js' })).note
  const nFuture = (await cache.remember(root, { text: '未来文件摘要', files: 'src/future.js' })).note

  // 不先调用 get，直接 dependents：内部自动重新校验磁盘 hash 并让受影响摘要失效。
  await writeFile(utilsAbsOf(root), 'export function format(x) { return x }\n')
  const afterEdit = await cache.dependents(root, 'src/utils.js')
  assert.deepEqual(afterEdit.changed.modified, ['src/utils.js'])
  assert.deepEqual(afterEdit.changed.counts, { modified: 1, added: 0, removed: 0 })
  assert.deepEqual(afterEdit.changed.added, [])
  assert.deepEqual(afterEdit.changed.removed, [])
  assert.deepEqual(
    afterEdit.invalidated.map((n) => n.id).sort(),
    [nUtils.id, nApp.id, nCli.id].sort(),
  )
  for (const item of afterEdit.invalidated) {
    assert.ok(item.staleReason.length > 0)
    assert.ok(Array.isArray(item.files))
  }
  // 只返回 active 且关联请求文件/依赖闭包的摘要；未来文件的摘要不受影响也不在结果中。
  assert.deepEqual(afterEdit.notes, [])
  const activeAfterEdit = await cache.get(root)
  assert.deepEqual(activeAfterEdit.notes.map((n) => n.id), [nFuture.id])
  assert.equal(activeAfterEdit.staleNotes, 3)

  // 新摘要：dependents 返回的 notes 仅限 active 且关联请求文件或其 dependents 的条目。
  const nUtils2 = (await cache.remember(root, { text: 'utils 新摘要', files: 'src/utils.js' })).note
  const nApp2 = (await cache.remember(root, { text: 'App 新摘要', files: 'src/App.jsx' })).note
  const linked = await cache.dependents(root, 'src/utils.js')
  assert.deepEqual(linked.invalidated, [])
  assert.deepEqual(linked.notes.map((n) => n.id).sort(), [nUtils2.id, nApp2.id].sort())
  const linkedAppCli = await cache.dependents(root, ['src/App.jsx', 'src/cli.js'])
  assert.deepEqual(linkedAppCli.notes.map((n) => n.id), [nApp2.id])
})

function utilsAbsOf(root) {
  return path.join(root, 'src', 'utils.js')
}

test('remember 后同 hash 不失效；修改依赖链上的文件/自身会让摘要失效并更新 outline', async () => {
  const { root, realRoot, dshHome, cache } = await createFixture()
  const first = await cache.get(root)
  const stateFile = stateFileFor(dshHome, realRoot)

  const nUtils = await cache.remember(root, { text: 'format 负责格式化文本', files: 'src/utils.js' })
  assert.equal(nUtils.note.files[0], 'src/utils.js')
  assert.ok(nUtils.note.id.startsWith('n_'))
  assert.ok(nUtils.note.createdAt)
  assert.deepEqual(nUtils.invalidated, [])
  assert.deepEqual(nUtils.linkedDependents, ['index.html', 'src/App.jsx', 'src/Button.vue', 'src/cli.js', 'src/index.js'])
  assert.equal(nUtils.stats.activeNotes, 1)
  assert.equal(nUtils.stats.staleNotes, 0)

  const nAppRes = await cache.remember(root, { text: '  应用组件树  ', files: ['src/App.jsx'] })
  assert.equal(nAppRes.note.text, '应用组件树')
  const nProject = await cache.remember(root, { text: '项目级：使用 React 与 Vite', files: [] })
  assert.deepEqual(nProject.note.files, [])
  assert.deepEqual(nProject.linkedDependents, [])
  const nIndex = await cache.remember(root, { text: '入口链从 src/index.js 开始', files: 'src/index.js' })
  assert.deepEqual(nIndex.linkedDependents, ['index.html', 'src/cli.js'])
  const nFuture = await cache.remember(root, { text: '未来会新增 src/future.js', files: 'src/future.js' })

  const ids = [nUtils.note.id, nAppRes.note.id, nProject.note.id, nIndex.note.id, nFuture.note.id]
  assert.equal(new Set(ids).size, 5)
  const afterRemember = await cache.get(root)
  assert.equal(afterRemember.stats.activeNotes, 5)
  assert.deepEqual(afterRemember.notes.map((n) => n.id), ids)

  // 只 touch mtime（内容 hash 不变）：不报告变更、不失效、不重写磁盘。
  const st0 = await stat(utilsAbsOf(root))
  await utimes(utilsAbsOf(root), new Date(st0.atimeMs + 5000), new Date(st0.mtimeMs + 5000))
  const stateBefore = await stat(stateFile)
  await delay(30)
  const sameHash = await cache.get(root)
  assert.equal(sameHash.firstVisit, false)
  assert.equal(sameHash.refreshed, false)
  assert.deepEqual(sameHash.invalidated, [])
  assert.deepEqual(sameHash.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(sameHash.notes.map((n) => n.id), ids)
  assert.equal(sameHash.staleNotes, 0)
  assert.equal(sameHash.outline, first.outline)
  assert.equal((await stat(stateFile)).mtimeMs, stateBefore.mtimeMs)

  // force/refresh：重建并重写，但没有真实差异时 changed 仍为零、摘要不失效。
  await delay(30)
  const forced = await cache.refresh(root)
  assert.equal(forced.firstVisit, false)
  assert.equal(forced.refreshed, true)
  assert.deepEqual(forced.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(forced.invalidated, [])
  assert.deepEqual(forced.notes.map((n) => n.id), ids)
  assert.equal(forced.outline, first.outline)
  assert.ok((await stat(stateFile)).mtimeMs > stateBefore.mtimeMs)

  // 修改被依赖链上的文件 src/theme.css：styles.css → index.js → cli/index.html 都应视为受影响。
  await writeFile(path.join(root, 'src', 'theme.css'), 'body { color: blue; }\n')
  const afterTheme = await cache.get(root)
  assert.equal(afterTheme.firstVisit, false)
  assert.equal(afterTheme.refreshed, true)
  assert.deepEqual(afterTheme.changed.modified, ['src/theme.css'])
  assert.deepEqual(afterTheme.changed.added, [])
  assert.deepEqual(afterTheme.changed.removed, [])
  assert.deepEqual(afterTheme.changed.counts, { modified: 1, added: 0, removed: 0 })
  assert.deepEqual(
    afterTheme.invalidated.map((n) => n.id).sort(),
    [nIndex.note.id, nProject.note.id].sort(),
  )
  for (const item of afterTheme.invalidated) {
    assert.deepEqual(Object.keys(item).sort(), ['files', 'id', 'staleReason', 'text'])
    assert.ok(item.staleReason.length > 0)
    assert.ok(item.text.length > 0)
  }
  const indexInvalidated = afterTheme.invalidated.find((n) => n.id === nIndex.note.id)
  assert.ok(indexInvalidated.staleReason.includes('src/index.js'))
  assert.ok(indexInvalidated.files.includes('src/index.js'))
  assert.equal(afterTheme.notes.length, 3)
  assert.equal(afterTheme.staleNotes, 2)
  assert.deepEqual(
    afterTheme.notes.map((n) => n.id).sort(),
    [nUtils.note.id, nAppRes.note.id, nFuture.note.id].sort(),
  )
  assert.equal(afterTheme.stats.staleNotes, 2)
  assert.equal(afterTheme.stats.activeNotes, 3)

  // 修改 utils.js 自身：新增外部依赖 axios、移除 @scope/pkg、新增组件 Widget → outline 必须重建。
  const outlineBeforeUtils = afterTheme.outline
  await writeFile(utilsAbsOf(root), [
    "import pad from 'lodash/fp'",
    "import axios from 'axios'",
    'export function format(x) { return axios(pad(x)) }',
    'export function Widget() { return null }',
    '',
  ].join('\n'))
  const afterUtils = await cache.get(root)
  assert.deepEqual(afterUtils.changed.modified, ['src/utils.js'])
  assert.deepEqual(afterUtils.changed.counts, { modified: 1, added: 0, removed: 0 })
  assert.deepEqual(
    afterUtils.invalidated.map((n) => n.id).sort(),
    [nUtils.note.id, nAppRes.note.id].sort(),
  )
  for (const item of afterUtils.invalidated) assert.ok(item.staleReason.length > 0)
  assert.equal(afterUtils.notes.length, 1)
  assert.equal(afterUtils.notes[0].id, nFuture.note.id)
  assert.equal(afterUtils.staleNotes, 4)

  assert.notEqual(afterUtils.outline, outlineBeforeUtils)
  assert.ok(afterUtils.outline.includes('axios'))
  assert.ok(afterUtils.outline.includes('Widget'))
  assert.ok(!afterUtils.outline.includes('@scope/pkg'))
  assert.ok(afterUtils.outline.length <= 6000)
  const names = afterUtils.externalDependencies.map((d) => d.name)
  assert.ok(names.includes('axios'))
  assert.ok(!names.includes('@scope/pkg'))
  assert.ok(names.includes('lodash'))
  assert.ok(afterUtils.components.some((c) => c.name === 'Widget' && c.file === 'src/utils.js'))

  // stale 记录保留在磁盘状态中（active note 仅 1 条；stale 4 条带 staleAt/staleReason）。
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  const stale = state.notes.filter((n) => n.stale)
  assert.equal(stale.length, 4)
  assert.equal(state.notes.length, 5)
  for (const note of stale) {
    assert.equal(typeof note.staleAt, 'string')
    assert.ok(note.staleAt.length > 0)
    assert.equal(typeof note.staleReason, 'string')
    assert.ok(note.staleReason.length > 0)
    assert.equal(typeof note.text, 'string')
    assert.ok(Array.isArray(note.files))
  }
})

test('新增与删除文件：changed 正确，相关摘要与导入方摘要失效', async () => {
  const { root, cache } = await createFixture()
  await cache.get(root)

  const nFuture = (await cache.remember(root, { text: '未来文件', files: 'src/future.js' })).note
  const nTheme = (await cache.remember(root, { text: '主题', files: 'src/theme.css' })).note
  const nStyles = (await cache.remember(root, { text: '样式入口', files: 'src/styles.css' })).note
  const nManifest = (await cache.remember(root, { text: '清单', files: 'package.json' })).note
  const nProject = (await cache.remember(root, { text: '项目摘要', files: [] })).note

  // 新增：之前记入但未索引的 src/future.js 现在出现 → 失效；项目级摘要也失效。
  await put(root, 'src/future.js', 'export function Future() { return null }\n')
  const added = await cache.get(root)
  assert.deepEqual(added.changed.added, ['src/future.js'])
  assert.deepEqual(added.changed.modified, [])
  assert.deepEqual(added.changed.removed, [])
  assert.deepEqual(added.changed.counts, { modified: 0, added: 1, removed: 0 })
  assert.deepEqual(
    added.invalidated.map((n) => n.id).sort(),
    [nFuture.id, nProject.id].sort(),
  )
  assert.equal(added.notes.length, 3)
  assert.equal(added.staleNotes, 2)
  assert.deepEqual(
    added.notes.map((n) => n.id).sort(),
    [nTheme.id, nStyles.id, nManifest.id].sort(),
  )
  assert.ok(added.components.some((c) => c.name === 'Future' && c.file === 'src/future.js'))
  assert.equal(added.stats.files, 18)

  // 删除 theme.css：被删除文件自身、其导入方 styles.css 以及 styles 的依赖链摘要都失效。
  await unlink(path.join(root, 'src', 'theme.css'))
  const removed = await cache.get(root)
  assert.deepEqual(removed.changed.removed, ['src/theme.css'])
  assert.deepEqual(removed.changed.modified, [])
  assert.deepEqual(removed.changed.added, [])
  assert.deepEqual(removed.changed.counts, { modified: 0, added: 0, removed: 1 })
  assert.deepEqual(
    removed.invalidated.map((n) => n.id).sort(),
    [nStyles.id, nTheme.id].sort(),
  )
  for (const item of removed.invalidated) {
    assert.ok(item.staleReason.length > 0)
    assert.ok(item.files.length > 0)
  }
  // 只有清单摘要仍 active；项目级摘要已在此前失效，不会重复列入 invalidated。
  assert.deepEqual(removed.notes.map((n) => n.id), [nManifest.id])
  assert.equal(removed.staleNotes, 4)
  assert.ok(!removed.invalidated.some((n) => n.id === nProject.id))
  // outline 重建后不再有旧依赖边。
  assert.ok(!removed.outline.includes('src/styles.css → src/theme.css'))
  const depStyles = await cache.dependents(root, 'src/styles.css')
  // index.html 直接 link 了 styles.css，src/index.js 直接 import 了 styles.css。
  assert.deepEqual(depStyles.direct, ['index.html', 'src/index.js'])
  assert.deepEqual(depStyles.transitive, ['index.html', 'src/cli.js', 'src/index.js'])
  assert.deepEqual(depStyles.notes, [])
})

test('跨实例持久化：新实例读取 notes/stale 状态与索引；force 刷新', async () => {
  const { root, dshHome, cache } = await createFixture()
  const first = await cache.get(root)
  const nUtils = (await cache.remember(root, { text: 'utils 知识', files: 'src/utils.js' })).note
  const nTheme = (await cache.remember(root, { text: '主题知识', files: 'src/theme.css' })).note
  const nProject = (await cache.remember(root, { text: '项目知识', files: [] })).note

  const cache2 = new ProjectContextCache({ dshHome })
  const r2 = await cache2.get(root)
  assert.equal(r2.projectId, first.projectId)
  assert.equal(r2.root, first.root)
  assert.equal(r2.firstVisit, false)
  assert.equal(r2.refreshed, false)
  assert.deepEqual(r2.invalidated, [])
  assert.deepEqual(r2.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(r2.notes.map((n) => n.id), [nUtils.id, nTheme.id, nProject.id])
  assert.equal(r2.staleNotes, 0)
  assert.equal(r2.outline, first.outline)
  assert.equal(r2.packageInfo.name, 'demo-project')

  await writeFile(path.join(root, 'src', 'theme.css'), 'body { padding: 0; }\n')
  const r3 = await cache2.get(root)
  assert.equal(r3.refreshed, true)
  assert.deepEqual(r3.changed.modified, ['src/theme.css'])
  assert.deepEqual(r3.invalidated.map((n) => n.id), [nTheme.id, nProject.id])
  assert.deepEqual(r3.notes.map((n) => n.id), [nUtils.id])
  assert.equal(r3.staleNotes, 2)

  // 新实例读取到已失效状态；未变化时不重写、不重复失效。
  const cache3 = new ProjectContextCache({ dshHome })
  const r4 = await cache3.get(root)
  assert.equal(r4.firstVisit, false)
  assert.equal(r4.refreshed, false)
  assert.deepEqual(r4.invalidated, [])
  assert.deepEqual(r4.notes.map((n) => n.id), [nUtils.id])
  assert.equal(r4.staleNotes, 2)
  assert.deepEqual(r4.notes, [nUtils])

  // 旧实例也从同一磁盘状态读取，不会用构建时内存覆盖已持久化状态。
  const r5 = await cache.get(root)
  assert.equal(r5.refreshed, false)
  assert.deepEqual(r5.notes.map((n) => n.id), [nUtils.id])
  assert.equal(r5.staleNotes, 2)

  const forced = await cache3.refresh(root)
  assert.equal(forced.firstVisit, false)
  assert.equal(forced.refreshed, true)
  assert.deepEqual(forced.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(forced.invalidated, [])
  assert.deepEqual(forced.notes.map((n) => n.id), [nUtils.id])
  assert.equal(forced.staleNotes, 2)

  const listed = await cache3.list(root)
  assert.equal(listed.refreshed, false)
  assert.deepEqual(listed.notes, forced.notes)
  assert.equal(listed.staleNotes, 2)
})

test('remember 校验、forget 完整 id/唯一前缀/歧义/不存在/stale note 清理', async () => {
  const { root, dshHome, cache } = await createFixture()
  await cache.get(root)

  await assert.rejects(() => cache.remember(root), /text/)
  await assert.rejects(() => cache.remember(root, { text: '   ', files: [] }), /text/)
  await assert.rejects(() => cache.remember(root, { text: 42, files: [] }), /text/)
  await assert.rejects(() => cache.remember(root, { text: 'x'.repeat(4001), files: [] }), /4000/)
  await assert.rejects(() => cache.remember(root, { text: 'ok', files: 123 }), /files/)
  await assert.rejects(() => cache.remember(root, { text: 'ok', files: ['package.json', 7] }), /files/)

  const maxed = await cache.remember(root, { text: `  ${'a'.repeat(4000)}  `, files: [] })
  assert.equal(maxed.note.text.length, 4000)
  assert.equal((await cache.forget(root, maxed.note.id)).removed, 1)

  const n1 = (await cache.remember(root, { text: 'note one', files: 'src/utils.js' })).note
  const n2 = (await cache.remember(root, { text: 'note two', files: 'src/App.jsx' })).note
  const n3 = (await cache.remember(root, { text: 'note three', files: [] })).note
  const n4 = (await cache.remember(root, { text: 'note four', files: 'src/future.js' })).note

  // 歧义前缀与不存在的 id 都返回 removed:0，不抛错、不误删。
  const ambiguous = await cache.forget(root, 'n_')
  assert.equal(ambiguous.removed, 0)
  assert.equal(ambiguous.notes.length, 4)
  assert.equal(ambiguous.staleNotes, 0)
  const missing = await cache.forget(root, 'n_missing')
  assert.equal(missing.removed, 0)
  assert.equal(missing.notes.length, 4)
  const emptyId = await cache.forget(root, '')
  assert.equal(emptyId.removed, 0)

  // 完整 id 删除。
  const f1 = await cache.forget(root, n1.id)
  assert.equal(f1.removed, 1)
  assert.equal(f1.notes.length, 3)
  assert.ok(!f1.notes.some((n) => n.id === n1.id))

  // 唯一前缀删除。
  const prefix = uniquePrefix(n2.id, [n2.id, n3.id, n4.id])
  assert.ok(prefix.length < n2.id.length)
  const f2 = await cache.forget(root, prefix)
  assert.equal(f2.removed, 1)
  assert.deepEqual(f2.notes.map((n) => n.id), [n3.id, n4.id])

  // 修改 App.jsx：项目级摘要 n3 失效，future 摘要 n4 保留。
  await writeFile(path.join(root, 'src', 'App.jsx'), 'export function App() { return null }\n')
  const changedApp = await cache.get(root)
  assert.deepEqual(changedApp.invalidated.map((n) => n.id), [n3.id])
  assert.equal(changedApp.staleNotes, 1)
  assert.deepEqual(changedApp.notes.map((n) => n.id), [n4.id])

  // 新摘要随后因自己的关联文件变更而失效，并可从 stale 集合中删除。
  const staleTarget = (await cache.remember(root, { text: 'stale target', files: 'src/utils.js' })).note
  await writeFile(path.join(root, 'src', 'utils.js'), 'export function format(x) { return String(x) }\n')
  const afterUtils = await cache.get(root)
  assert.deepEqual(afterUtils.invalidated.map((n) => n.id), [staleTarget.id])
  assert.equal(afterUtils.staleNotes, 2)
  assert.deepEqual(afterUtils.notes.map((n) => n.id), [n4.id])

  const fStale = await cache.forget(root, staleTarget.id)
  assert.equal(fStale.removed, 1)
  assert.equal(fStale.staleNotes, 1)
  assert.deepEqual(fStale.notes.map((n) => n.id), [n4.id])

  const cache2 = new ProjectContextCache({ dshHome })
  const persisted = await cache2.get(root)
  assert.equal(persisted.refreshed, false)
  assert.equal(persisted.staleNotes, 1)
  assert.deepEqual(persisted.notes.map((n) => n.id), [n4.id])
})

test('maxFiles 截断：确定性排序、truncated 持久、changed 数组最多 50 项', async () => {
  const base = await tempDir('dsh-frugal-trunc-')
  const root = path.join(base, 'project')
  const dshHome = path.join(base, 'home')
  await mkdir(root, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  for (let i = 0; i < 60; i++) {
    await put(root, `f${String(i).padStart(2, '0')}.js`, `export const v${i} = ${i}\n`)
  }
  const cache = new ProjectContextCache({ dshHome, config: { maxFiles: 55 } })
  const r = await cache.get(root)
  assert.equal(r.truncated, true)
  assert.equal(r.stats.truncated, true)
  assert.equal(r.stats.files, 55)
  assert.equal(r.stats.indexed, 55)
  assert.equal(r.changed.counts.added, 55)
  assert.equal(r.changed.added.length, 50)
  assert.deepEqual(r.changed.added, Array.from({ length: 50 }, (_, i) => `f${String(i).padStart(2, '0')}.js`))
  assert.ok(r.outline.includes('已截断'))

  const r2 = await cache.get(root)
  assert.equal(r2.firstVisit, false)
  assert.equal(r2.refreshed, false)
  assert.equal(r2.truncated, true)
  assert.deepEqual(r2.changed.counts, { modified: 0, added: 0, removed: 0 })

  // 被截断掉的文件发生变化不会报告（不在索引内）。
  await writeFile(path.join(root, 'f58.js'), 'export const v = 99\n')
  const r3 = await cache.get(root)
  assert.equal(r3.refreshed, false)
  assert.equal(r3.truncated, true)
  assert.deepEqual(r3.changed.counts, { modified: 0, added: 0, removed: 0 })

  // 修改纳入索引的文件 → modified。
  await writeFile(path.join(root, 'f00.js'), 'export const v = 100\n')
  const r4 = await cache.get(root)
  assert.equal(r4.refreshed, true)
  assert.deepEqual(r4.changed.modified, ['f00.js'])
  assert.deepEqual(r4.changed.counts, { modified: 1, added: 0, removed: 0 })

  // 新增排序靠前的文件会把末尾 f54.js 挤出索引：added 与 removed 同时报告。
  await put(root, 'a.js', 'export const a = 1\n')
  const r5 = await cache.get(root)
  assert.equal(r5.truncated, true)
  assert.equal(r5.stats.files, 55)
  assert.deepEqual(r5.changed.added, ['a.js'])
  assert.deepEqual(r5.changed.removed, ['f54.js'])
  assert.deepEqual(r5.changed.modified, [])
  assert.deepEqual(r5.changed.counts, { modified: 0, added: 1, removed: 1 })
})

test('超大文件计算完整 SHA-256 但不解析内容；二进制只 hash 不解析依赖/组件', async () => {
  const base = await tempDir('dsh-frugal-large-')
  const root = path.join(base, 'project')
  const dshHome = path.join(base, 'home')
  await mkdir(root, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await put(root, 'big.txt', 'x'.repeat(2048))
  await put(root, 'blob.js', Buffer.concat([
    Buffer.from("import nope from 'ghost-pkg'\nfunction Ghost() { return null }\n"),
    Buffer.from([0, 1, 2, 3]),
  ]))
  await put(root, 'small.js', "import { x } from './small-dep.js'\nfunction helper() { return x }\n")
  await put(root, 'small-dep.js', 'export const x = 1\n')

  const cache = new ProjectContextCache({ dshHome, config: { maxFileBytes: 1024 } })
  const r = await cache.get(root)
  assert.equal(r.stats.files, 4)
  assert.equal(r.stats.skippedLarge, 1)
  assert.equal(r.stats.indexed, 3)
  assert.equal(r.truncated, false)
  assert.equal(r.changed.counts.added, 4)
  assert.ok(r.changed.added.includes('big.txt'))
  assert.equal(r.externalDependencies.some((d) => d.name === 'ghost-pkg'), false)
  assert.equal(r.components.some((c) => c.name === 'Ghost' || c.name === 'helper'), false)
  assert.equal(r.stats.edges, 1)
  assert.ok(r.outline.includes('超大文件'))
  assert.ok(!r.outline.includes('Ghost'))

  const r2 = await cache.get(root)
  assert.equal(r2.refreshed, false)
  assert.deepEqual(r2.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(r2.invalidated, [])

  const nBig = (await cache.remember(root, { text: '大文件说明', files: 'big.txt' })).note
  const bigAbs = path.join(root, 'big.txt')
  const st = await stat(bigAbs)
  await utimes(bigAbs, new Date(st.atimeMs + 10000), new Date(st.mtimeMs + 10000))
  // 只改时间不改内容：内容 hash 相同，不报告变更、不失效。
  const touched = await cache.get(root)
  assert.equal(touched.refreshed, false)
  assert.deepEqual(touched.invalidated, [])

  // 同大小、恢复原 mtime 但内容不同：完整 SHA-256 仍能发现变化并失效摘要。
  await writeFile(bigAbs, 'y'.repeat(2048))
  await utimes(bigAbs, new Date(st.atimeMs), new Date(st.mtimeMs))
  const r3 = await cache.get(root)
  assert.equal(r3.refreshed, true)
  assert.deepEqual(r3.changed.modified, ['big.txt'])
  assert.deepEqual(r3.changed.counts, { modified: 1, added: 0, removed: 0 })
  assert.deepEqual(r3.invalidated.map((n) => n.id), [nBig.id])
  assert.ok(r3.invalidated[0].staleReason.length > 0)

  // 再次扫描不反复报告，说明 skipped 指纹稳定。
  const r4 = await cache.get(root)
  assert.equal(r4.refreshed, false)
  assert.deepEqual(r4.changed.counts, { modified: 0, added: 0, removed: 0 })

  // 二进制仍按内容 hash 检测变化。
  await put(root, 'blob.js', Buffer.concat([
    Buffer.from("import nope from 'ghost-pkg'\nfunction Ghost() { return null }\n"),
    Buffer.from([0, 1, 2, 4]),
  ]))
  const r5 = await cache.get(root)
  assert.deepEqual(r5.changed.modified, ['blob.js'])

  const state = JSON.parse(await readFile(stateFileFor(dshHome, await realpath(root)), 'utf8'))
  const bigFp = state.files['big.txt']
  assert.equal(bigFp.skipped, true)
  assert.equal(bigFp.hash, sha256Hex(await readFile(bigAbs)))
  assert.equal(bigFp.hash.length, 64)
  assert.equal(bigFp.size, 2048)
  assert.equal(state.files['blob.js'].binary, true)
  assert.equal(state.files['small.js'].binary, false)
  assert.equal(state.files['blob.js'].hash.length, 64)
})

test('ignoreDirs 数组覆盖默认值；maxDepth 限制深层目录', async () => {
  const { root, cache } = await createFixture({ config: { ignoreDirs: ['custom-ignored'], maxDepth: 2 } })
  await put(root, 'custom-ignored/x.js', 'export const x = 1\n')
  await put(root, 'a/b/c/d/e/deep.js', 'export const deep = 1\n')
  const r = await cache.get(root)
  assert.ok(!r.changed.added.some((f) => f.startsWith('custom-ignored/')))
  // 覆盖默认后 node_modules 不再被忽略，会被索引。
  assert.ok(r.changed.added.includes('node_modules/dep/index.js'))
  // 深层文件（深度 5）超过 maxDepth=2 被跳过。
  assert.ok(!r.changed.added.some((f) => f.endsWith('deep.js')))
  assert.ok(r.changed.added.includes('package.json'))
  assert.ok(r.changed.added.includes('src/index.js'))
})

test('同实例并发 remember 串行执行，不会互相覆盖状态文件', async () => {
  const { root, realRoot, dshHome, cache } = await createFixture()
  await cache.get(root)
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => cache.remember(root, { text: `并发摘要 ${i}`, files: 'package.json' })),
  )
  const ids = new Set(results.map((r) => r.note.id))
  assert.equal(ids.size, 8)
  const final = await cache.get(root)
  assert.equal(final.notes.length, 8)
  assert.deepEqual(new Set(final.notes.map((n) => n.id)), ids)
  assert.equal(final.stats.activeNotes, 8)
  const state = JSON.parse(await readFile(stateFileFor(dshHome, realRoot), 'utf8'))
  assert.equal(state.notes.length, 8)
  assert.deepEqual(new Set(state.notes.map((n) => n.id)), ids)
})

async function pathExists(target) {
  try {
    await lstat(target)
    return true
  } catch {
    return false
  }
}

async function createMiniProject(base, name, rel, content) {
  const root = path.join(base, name)
  await mkdir(root, { recursive: true })
  await put(root, rel, content)
  return root
}

test('同大小同 mtime 的小文件与超大文件内容变化均被 SHA-256 指纹发现', async () => {
  const base = await tempDir('dsh-frugal-same-meta-')
  const root = path.join(base, 'project')
  const dshHome = path.join(base, 'home')
  await mkdir(root, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  const smallOld = "export const value = 'aaaa'\n"
  const smallNew = "export const value = 'bbbb'\n"
  assert.equal(Buffer.byteLength(smallOld), Buffer.byteLength(smallNew))
  await put(root, 'small.js', smallOld)
  await put(root, 'large.txt', 'a'.repeat(2048))
  const cache = new ProjectContextCache({ dshHome, config: { maxFileBytes: 1024 } })
  const first = await cache.get(root)
  assert.equal(first.stats.skippedLarge, 1)
  const nSmall = (await cache.remember(root, { text: '小文件说明', files: 'small.js' })).note
  const nLarge = (await cache.remember(root, { text: '超大文件说明', files: 'large.txt' })).note

  const smallAbs = path.join(root, 'small.js')
  const largeAbs = path.join(root, 'large.txt')
  const smallBefore = await stat(smallAbs)
  const largeBefore = await stat(largeAbs)
  await writeFile(smallAbs, smallNew)
  await writeFile(largeAbs, 'b'.repeat(2048))
  await utimes(smallAbs, smallBefore.atime, smallBefore.mtime)
  await utimes(largeAbs, largeBefore.atime, largeBefore.mtime)
  assert.equal((await stat(smallAbs)).size, smallBefore.size)
  assert.equal((await stat(largeAbs)).size, largeBefore.size)

  const changed = await cache.get(root)
  assert.equal(changed.refreshed, true)
  assert.deepEqual(changed.changed.modified, ['large.txt', 'small.js'])
  assert.deepEqual(changed.invalidated.map((n) => n.id).sort(), [nSmall.id, nLarge.id].sort())
  assert.equal(changed.notes.length, 0)

  const state = JSON.parse(await readFile(stateFileFor(dshHome, await realpath(root)), 'utf8'))
  assert.equal(state.files['small.js'].hash, sha256Hex(Buffer.from(smallNew)))
  assert.equal(state.files['large.txt'].hash, sha256Hex(Buffer.from('b'.repeat(2048))))
  assert.equal(state.files['large.txt'].skipped, true)
})

test('文件重命名同时报告 removed/added，并失效旧路径与导入方摘要', async () => {
  const base = await tempDir('dsh-frugal-rename-')
  const root = path.join(base, 'project')
  const dshHome = path.join(base, 'home')
  await mkdir(root, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await put(root, 'src/a.js', 'export function Alpha() { return 1 }\n')
  await put(root, 'src/use.js', "import { Alpha } from './a.js'\nexport function Use() { return Alpha() }\n")
  const cache = new ProjectContextCache({ dshHome })
  await cache.get(root)
  const nOld = (await cache.remember(root, { text: '旧模块说明', files: 'src/a.js' })).note
  const nUse = (await cache.remember(root, { text: '旧模块使用方', files: 'src/use.js' })).note

  await rename(path.join(root, 'src', 'a.js'), path.join(root, 'src', 'b.js'))
  const r = await cache.get(root)
  assert.equal(r.refreshed, true)
  assert.deepEqual(r.changed.added, ['src/b.js'])
  assert.deepEqual(r.changed.removed, ['src/a.js'])
  assert.deepEqual(r.changed.modified, [])
  assert.deepEqual(r.changed.counts, { modified: 0, added: 1, removed: 1 })
  assert.deepEqual(r.invalidated.map((n) => n.id).sort(), [nOld.id, nUse.id].sort())
  assert.deepEqual(r.notes, [])
  assert.ok(!r.outline.includes('src/a.js →') && !r.outline.includes('→ src/a.js'))
  assert.ok(!r.changed.added.includes('src/a.js'))
  assert.ok(r.components.some((c) => c.name === 'Alpha' && c.file === 'src/b.js'))
  const oldDeps = await cache.dependents(root, 'src/a.js')
  assert.deepEqual(oldDeps.direct, [])
})

test('同名文件位于不同目录时依赖、知识摘要与失效互相隔离', async () => {
  const base = await tempDir('dsh-frugal-same-name-')
  const root = path.join(base, 'project')
  const dshHome = path.join(base, 'home')
  await mkdir(root, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await put(root, 'src/a/utils.js', 'export function formatA(x) { return x }\n')
  await put(root, 'src/b/utils.js', 'export function formatB(x) { return x }\n')
  await put(root, 'src/a/main.js', "import { formatA } from './utils.js'\nexport function MainA() { return formatA(1) }\n")
  await put(root, 'src/b/main.js', "import { formatB } from './utils.js'\nexport function MainB() { return formatB(1) }\n")
  const cache = new ProjectContextCache({ dshHome })
  const r = await cache.get(root)
  assert.ok(r.stats.files === 4)
  assert.deepEqual((await cache.dependents(root, 'src/a/utils.js')).direct, ['src/a/main.js'])
  assert.deepEqual((await cache.dependents(root, 'src/b/utils.js')).direct, ['src/b/main.js'])
  const noteA = (await cache.remember(root, { text: 'A 目录工具说明', files: 'src/a/utils.js' })).note
  const noteB = (await cache.remember(root, { text: 'B 目录工具说明', files: 'src/b/utils.js' })).note
  assert.deepEqual(noteA.files, ['src/a/utils.js'])
  assert.deepEqual(noteB.files, ['src/b/utils.js'])

  await writeFile(path.join(root, 'src', 'a', 'utils.js'), 'export function formatA(x) { return String(x) }\n')
  const after = await cache.get(root)
  assert.deepEqual(after.changed.modified, ['src/a/utils.js'])
  assert.deepEqual(after.invalidated.map((n) => n.id), [noteA.id])
  assert.deepEqual(after.notes.map((n) => n.id), [noteB.id])
  const state = JSON.parse(await readFile(stateFileFor(dshHome, await realpath(root)), 'utf8'))
  assert.ok(state.files['src/a/utils.js'] && state.files['src/b/utils.js'])
  assert.notEqual(state.files['src/a/utils.js'].hash, state.files['src/b/utils.js'].hash)
})

test('不同项目之间缓存目录、变更失效与知识摘要严格隔离', async () => {
  const base = await tempDir('dsh-frugal-isolation-')
  const dshHome = path.join(base, 'home')
  await mkdir(dshHome, { recursive: true })
  const rootA = await createMiniProject(base, 'project-a', 'src/shared.js', 'export function A() { return "a" }\n')
  const rootB = await createMiniProject(base, 'project-b', 'src/shared.js', 'export function B() { return "b" }\n')
  const cache = new ProjectContextCache({ dshHome })
  const firstA = await cache.get(rootA)
  const firstB = await cache.get(rootB)
  assert.notEqual(firstA.projectId, firstB.projectId)
  assert.equal(firstA.firstVisit, true)
  assert.equal(firstB.firstVisit, true)
  const noteA = (await cache.remember(rootA, { text: '仅属于项目 A 的说明', files: 'src/shared.js' })).note
  const noteB = (await cache.remember(rootB, { text: '仅属于项目 B 的说明', files: 'src/shared.js' })).note
  assert.deepEqual((await cache.get(rootA)).notes.map((n) => n.id), [noteA.id])
  assert.deepEqual((await cache.get(rootB)).notes.map((n) => n.id), [noteB.id])

  await writeFile(path.join(rootA, 'src', 'shared.js'), 'export function A() { return 2 }\n')
  const afterA = await cache.get(rootA)
  const untouchedB = await cache.get(rootB)
  assert.deepEqual(afterA.changed.modified, ['src/shared.js'])
  assert.deepEqual(afterA.invalidated.map((n) => n.id), [noteA.id])
  assert.deepEqual(afterA.notes, [])
  assert.equal(untouchedB.refreshed, false)
  assert.deepEqual(untouchedB.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(untouchedB.invalidated, [])
  assert.deepEqual(untouchedB.notes.map((n) => n.id), [noteB.id])

  const stateA = await readFile(stateFileFor(dshHome, await realpath(rootA)), 'utf8')
  const stateB = await readFile(stateFileFor(dshHome, await realpath(rootB)), 'utf8')
  assert.ok(!stateA.includes('仅属于项目 B 的说明') && !stateA.includes(rootB))
  assert.ok(!stateB.includes('仅属于项目 A 的说明') && !stateB.includes(rootA))
  assert.equal(JSON.parse(stateA).projectId, firstA.projectId)
  assert.equal(JSON.parse(stateB).projectId, firstB.projectId)
})

test('敏感路径在读取前排除，疑似凭据内容不进入索引、状态、摘要或知识', async () => {
  const { root, realRoot, dshHome, cache } = await createFixture({ config: { maxFileBytes: 1024 } })
  const fakeSecrets = [
    'sk-test_1234567890abcdefghijklmnop',
    'SuperSecretValue123',
    'MIIBVQIBADANBgkqhkiG9w0BAQEFAASC',
    'supersecret',
    'AKIAIOSFODNN7EXAMPLE',
    'PlainSecret12345',
  ]
  await put(root, '.env', 'API_KEY=sk-test_1234567890abcdefghijklmnop\n')
  await put(root, 'config/prod.env', 'DB_PASSWORD=SuperSecretValue123\n')
  await put(root, '.npmrc', '//registry.example/:_authToken=npm_1234567890abcdefghijklmnop\n')
  await put(root, '.ssh/id_rsa', '-----BEGIN OPENSSH PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n')
  await put(root, '.aws/credentials', '[default]\naws_access_key_id = AKIAIOSFODNN7EXAMPLE\n')
  await put(root, 'certs/server.pem', '-----BEGIN CERTIFICATE-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n')
  await put(root, 'config/credentials.json', '{"password":"SuperSecretValue123"}')
  await put(root, 'src/config.js', 'export const apiKey = "sk-test_1234567890abcdefghijklmnop"\n')
  await put(root, 'src/db.js', 'export const password = "SuperSecretValue123"\n')
  await put(root, 'src/key.js', 'export const material = `-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----`\n')
  await put(root, 'config/connection.json', '{"url":"postgres://admin:supersecret@db.example/app"}')
  await put(root, 'src/aws.js', "export const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE'\n")
  await put(root, 'large-notes.txt', `${'a'.repeat(1800)}\napiKey = "sk-test_1234567890abcdefghijklmnop"\n${'b'.repeat(1800)}\n`)
  await put(root, 'src/safe.js', "import { x } from './normal.js'\nexport function SafeComponent() { return x }\n")
  await put(root, 'src/normal.js', 'export const x = 1\n')

  const r = await cache.get(root)
  assert.equal(r.stats.skippedSensitive, 15)
  const stateFile = stateFileFor(dshHome, realRoot)
  const stateText = await readFile(stateFile, 'utf8')
  const state = JSON.parse(stateText)
  assert.ok(state.files['src/safe.js'] && state.files['src/normal.js'])
  assert.ok(r.components.some((c) => c.name === 'SafeComponent' && c.file === 'src/safe.js'))
  const forbiddenPaths = [
    '.env', 'config/prod.env', '.npmrc', '.ssh/id_rsa', '.aws/credentials', 'certs/server.pem',
    'config/credentials.json', 'src/config.js', 'src/db.js', 'src/key.js', 'config/connection.json', 'src/aws.js',
    'large-notes.txt',
  ]
  for (const rel of forbiddenPaths) {
    assert.equal(state.files[rel], undefined, `状态不应包含敏感/凭据文件 ${rel}`)
    assert.ok(!r.changed.added.includes(rel), `变更列表不应暴露敏感文件 ${rel}`)
    assert.ok(!r.outline.includes(rel), `outline 不应包含敏感文件 ${rel}`)
  }
  for (const needle of [...fakeSecrets, '.ssh', '.aws', '.npmrc', 'server.pem', 'credentials.json']) {
    assert.ok(!r.outline.includes(needle), `outline 不应泄漏 ${needle}`)
    assert.ok(!stateText.includes(needle), `state.json 不应持久化 ${needle}`)
  }
  assert.ok(r.outline.includes('已排除敏感或不可缓存条目：15 个'))

  await assert.rejects(
    () => cache.remember(root, { text: 'API_KEY=sk-test_1234567890abcdefghijklmnop', files: [] }),
    /敏感|凭据/,
  )
  await assert.rejects(() => cache.remember(root, { text: '配置说明', files: 'src/config.js' }), /敏感|不可缓存|关联文件/)
  await assert.rejects(() => cache.remember(root, { text: '环境说明', files: '.env' }), /敏感|不可缓存/)
  await assert.rejects(() => cache.dependents(root, '.env'), /敏感|不可缓存/)
  const afterRejects = await cache.get(root)
  assert.deepEqual(afterRejects.notes, [])
  assert.ok(!(await readFile(stateFile, 'utf8')).includes('PlainSecret12345'))

  const saved = await cache.remember(root, { text: '安全模块只包含正常导出', files: 'src/safe.js' })
  assert.equal(saved.note.files[0], 'src/safe.js')
  const savedState = await readFile(stateFile, 'utf8')
  assert.ok(savedState.includes('安全模块只包含正常导出'))
  for (const secret of fakeSecrets) assert.ok(!savedState.includes(secret))
})

test('符号链接与 junction 指向项目外时不进入索引，关联请求被拒绝且不越界', async (t) => {
  const base = await tempDir('dsh-frugal-symlink-')
  const root = path.join(base, 'project')
  const outside = path.join(base, 'outside')
  const dshHome = path.join(base, 'home')
  await mkdir(root, { recursive: true })
  await mkdir(outside, { recursive: true })
  await mkdir(dshHome, { recursive: true })
  await put(root, 'src/app.js', "import './inside.js'\nexport function App() { return 1 }\n")
  await put(root, 'src/inside.js', 'export const inside = 1\n')
  await put(outside, 'external.js', 'export const OutsideModule = 1\n')
  const linkDir = path.join(root, 'vendor-link')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  try {
    await symlink(outside, linkDir, linkType)
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error?.code)) {
      t.skip(`当前环境不能创建目录符号链接：${error.code}`)
      return
    }
    throw error
  }
  const cache = new ProjectContextCache({ dshHome })
  const r = await cache.get(root)
  assert.ok(r.changed.added.includes('src/app.js'))
  assert.ok(!r.changed.added.includes('vendor-link/external.js'))
  assert.ok(!r.outline.includes('OutsideModule') && !r.outline.includes('vendor-link'))
  const stateText = await readFile(stateFileFor(dshHome, await realpath(root)), 'utf8')
  assert.ok(!stateText.includes('vendor-link') && !stateText.includes('OutsideModule'))
  await assert.rejects(
    () => cache.remember(root, { text: '外部链接说明', files: 'vendor-link/external.js' }),
    /关联文件/,
  )
  const manual = await readFile(path.join(outside, 'external.js'), 'utf8')
  assert.ok(manual.includes('OutsideModule'))

  const alias = path.join(base, 'project-alias')
  try {
    await symlink(root, alias, linkType)
  } catch {
    return
  }
  const viaAlias = await cache.get(alias)
  assert.equal(viaAlias.root, await realpath(root))
  assert.equal(viaAlias.projectId, r.projectId)
  assert.equal(viaAlias.firstVisit, false)
  assert.equal(viaAlias.refreshed, false)
})

test('损坏状态自动重建；遗留敏感知识被清理；读写失败安全降级且不破坏原文件', async () => {
  const { root, realRoot, dshHome, cache } = await createFixture()
  await cache.get(root)
  const stateFile = stateFileFor(dshHome, realRoot)
  await cache.remember(root, { text: '将被损坏状态丢失的摘要', files: 'package.json' })
  await writeFile(stateFile, '{"version":1,')
  const recovered = await cache.get(root)
  assert.equal(recovered.firstVisit, true)
  assert.equal(recovered.refreshed, true)
  assert.deepEqual(recovered.notes, [])
  assert.equal(recovered.cachePersisted, true)
  const rebuilt = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(rebuilt.version, 1)
  assert.deepEqual(rebuilt.notes, [])
  assert.ok(rebuilt.graph.outline.includes('demo-project'))

  // 模拟旧版持久化了凭据摘要与 .env 指纹：加载时清洗，下一次保存从状态中移除。
  const tampered = JSON.parse(JSON.stringify(rebuilt))
  tampered.notes = [
    { id: 'n_secret', text: 'password = "PlainSecret12345"', files: ['.env', 'src/utils.js'], createdAt: new Date().toISOString() },
    { id: 'n_ok', text: '正常迁移摘要', files: ['src/utils.js'], createdAt: new Date().toISOString() },
  ]
  tampered.files['.env'] = { hash: 'a'.repeat(64), size: 10, mtimeMs: 1, binary: false }
  await writeFile(stateFile, JSON.stringify(tampered))
  const sanitized = await cache.get(root)
  assert.equal(sanitized.refreshed, false)
  assert.deepEqual(sanitized.notes.map((n) => n.id), ['n_ok'])
  assert.equal(sanitized.cachePersisted, true)
  const cleanedText = await readFile(stateFile, 'utf8')
  assert.ok(!cleanedText.includes('PlainSecret12345') && !cleanedText.includes('n_secret'))
  assert.equal(JSON.parse(cleanedText).files['.env'], undefined)

  // 缺少/错误 projectId 的状态不能把别的项目摘要当成当前项目知识。
  const foreign = JSON.parse(cleanedText)
  delete foreign.projectId
  foreign.notes = [{ id: 'n_foreign', text: '不应跨项目泄漏的知识', files: [], createdAt: new Date().toISOString() }]
  await writeFile(stateFile, JSON.stringify(foreign))
  const reset = await cache.get(root)
  assert.equal(reset.firstVisit, true)
  assert.deepEqual(reset.notes, [])
  assert.equal(reset.cachePersisted, true)
  const resetStateText = await readFile(stateFile, 'utf8')
  assert.ok(!resetStateText.includes('n_foreign') && !resetStateText.includes('不应跨项目泄漏的知识'))
  assert.equal(JSON.parse(resetStateText).projectId, reset.projectId)

  // dshHome 是普通文件：缓存不可写，但读取仍返回实时索引，不破坏该文件。
  const base = await tempDir('dsh-frugal-degrade-')
  const degradeRoot = await createMiniProject(base, 'project', 'src/a.js', 'export function Degraded() { return 1 }\n')
  const badHome = path.join(base, 'home-is-file')
  await writeFile(badHome, 'original-home-content')
  const degraded = new ProjectContextCache({ dshHome: badHome })
  const got = await degraded.get(degradeRoot)
  assert.equal(got.firstVisit, true)
  assert.equal(got.cachePersisted, false)
  assert.match(got.warning, /无法写入|不可写|无法/)
  assert.ok(got.components.some((c) => c.name === 'Degraded'))
  assert.equal(await readFile(badHome, 'utf8'), 'original-home-content')
  const deps = await degraded.dependents(degradeRoot, ['src/a.js'])
  assert.deepEqual(deps.files, ['src/a.js'])
  assert.equal(deps.cachePersisted, false)
  assert.match(deps.warning, /无法写入|不可写|无法/)
  await assert.rejects(() => degraded.remember(degradeRoot, { text: '不可持久化', files: [] }), /不可写/)

  // 已有 state.json 读取失败（这里用目录模拟不可作为文件读取）：不覆盖原路径。
  const home2 = path.join(base, 'home2')
  const realDegradeRoot = await realpath(degradeRoot)
  const stateFile2 = stateFileFor(home2, realDegradeRoot)
  await mkdir(stateFile2, { recursive: true })
  const degradedRead = new ProjectContextCache({ dshHome: home2 })
  const got2 = await degradedRead.get(degradeRoot)
  assert.equal(got2.cachePersisted, false)
  assert.match(got2.warning, /无法写入|不可写|无法/)
  assert.equal((await lstat(stateFile2)).isDirectory(), true)
})

test('跨实例并发 remember/get 串行化，所有已确认摘要保留且状态 JSON 有效', async () => {
  const { root, realRoot, dshHome, cache } = await createFixture()
  await cache.get(root)
  const cacheA = new ProjectContextCache({ dshHome })
  const cacheB = new ProjectContextCache({ dshHome })
  const writes = Array.from({ length: 10 }, (_, i) => {
    const target = i % 2 === 0 ? cacheA : cacheB
    return target.remember(root, { text: `跨实例并发摘要 ${i}`, files: 'package.json' })
  })
  const reads = [cacheA.get(root), cacheB.get(root), cacheA.dependents(root, 'src/utils.js')]
  const results = await Promise.all([...writes, ...reads])
  const ids = new Set(results.slice(0, writes.length).map((r) => r.note.id))
  assert.equal(ids.size, 10)
  const final = await cache.get(root)
  assert.equal(final.notes.length, 10)
  assert.deepEqual(new Set(final.notes.map((n) => n.id)), ids)
  const state = JSON.parse(await readFile(stateFileFor(dshHome, realRoot), 'utf8'))
  assert.equal(state.notes.length, 10)
  assert.deepEqual(new Set(state.notes.map((n) => n.id)), ids)
  const lockStillThere = await pathExists(path.join(path.dirname(stateFileFor(dshHome, realRoot)), 'state.lock'))
  assert.equal(lockStillThere, false)
})

test('缓存容量 LRU、过期回收与含有效知识条目的保护策略', async () => {
  const base = await tempDir('dsh-frugal-retention-')
  const homeCap = path.join(base, 'home-cap')
  const rootA = await createMiniProject(base, 'cap-a', 'src/a.js', 'export function CapA() { return 1 }\n')
  const rootB = await createMiniProject(base, 'cap-b', 'src/b.js', 'export function CapB() { return 2 }\n')
  const rootC = await createMiniProject(base, 'cap-c', 'src/c.js', 'export function CapC() { return 3 }\n')
  const capCache = new ProjectContextCache({ dshHome: homeCap, config: { maxProjects: 2, retentionDays: 0 } })
  await capCache.get(rootA)
  await capCache.get(rootB)
  const stateA = stateFileFor(homeCap, await realpath(rootA))
  const stateB = stateFileFor(homeCap, await realpath(rootB))
  const stateC = stateFileFor(homeCap, await realpath(rootC))
  const now = Date.now()
  await utimes(stateA, new Date(now - 60000), new Date(now - 60000))
  await utimes(stateB, new Date(now - 30000), new Date(now - 30000))
  await capCache.get(rootC)
  assert.equal(await pathExists(path.dirname(stateA)), false)
  assert.equal(await pathExists(stateB), true)
  assert.equal(await pathExists(stateC), true)

  // 有过期 TTL 的最旧无知识缓存被回收。
  const homeTtl = path.join(base, 'home-ttl')
  const rootOld = await createMiniProject(base, 'ttl-old', 'src/old.js', 'export function Old() { return 1 }\n')
  const rootNew = await createMiniProject(base, 'ttl-new', 'src/new.js', 'export function New() { return 1 }\n')
  const ttlCache = new ProjectContextCache({ dshHome: homeTtl, config: { maxProjects: 0, retentionDays: 2 } })
  await ttlCache.get(rootOld)
  const oldState = stateFileFor(homeTtl, await realpath(rootOld))
  const oldTime = new Date(Date.now() - 3 * 86400000)
  await utimes(oldState, oldTime, oldTime)
  await ttlCache.get(rootNew)
  assert.equal(await pathExists(path.dirname(oldState)), false)
  assert.equal(await pathExists(stateFileFor(homeTtl, await realpath(rootNew))), true)

  // 含有效已确认知识的缓存受保护：容量压力下优先淘汰其他可再生缓存。
  const homeProtected = path.join(base, 'home-protected')
  const rootD = await createMiniProject(base, 'protect-d', 'src/d.js', 'export function ProtectD() { return 1 }\n')
  const rootE = await createMiniProject(base, 'protect-e', 'src/e.js', 'export function ProtectE() { return 1 }\n')
  const rootF = await createMiniProject(base, 'protect-f', 'src/f.js', 'export function ProtectF() { return 1 }\n')
  const protectedCache = new ProjectContextCache({ dshHome: homeProtected, config: { maxProjects: 1, retentionDays: 0 } })
  await protectedCache.get(rootD)
  await protectedCache.remember(rootD, { text: '需要保留的已确认说明', files: [] })
  await protectedCache.get(rootE)
  await protectedCache.get(rootF)
  const stateD = stateFileFor(homeProtected, await realpath(rootD))
  const stateE = stateFileFor(homeProtected, await realpath(rootE))
  assert.equal(await pathExists(stateD), true)
  assert.equal(await pathExists(stateE), false)
  assert.equal(await pathExists(stateFileFor(homeProtected, await realpath(rootF))), true)
  const keptD = await protectedCache.get(rootD)
  assert.deepEqual(keptD.notes.map((n) => n.text), ['需要保留的已确认说明'])
})

test('旧版 SHA-1 状态可无损迁移到 SHA-256，不误失效已确认摘要', async () => {
  const { root, realRoot, dshHome, cache } = await createFixture()
  await cache.get(root)
  const note = (await cache.remember(root, { text: '迁移保留摘要', files: 'src/utils.js' })).note
  const stateFile = stateFileFor(dshHome, realRoot)
  const legacy = JSON.parse(await readFile(stateFile, 'utf8'))
  delete legacy.hashAlgorithm
  for (const [rel, fp] of Object.entries(legacy.files)) {
    if (fp.skipped) continue
    fp.hash = sha1Hex(await readFile(path.join(root, ...rel.split('/'))))
  }
  await writeFile(stateFile, JSON.stringify(legacy))
  const fresh = new ProjectContextCache({ dshHome })
  const migrated = await fresh.get(root)
  assert.equal(migrated.firstVisit, false)
  assert.equal(migrated.refreshed, false)
  assert.deepEqual(migrated.invalidated, [])
  assert.deepEqual(migrated.changed.counts, { modified: 0, added: 0, removed: 0 })
  assert.deepEqual(migrated.notes.map((n) => n.id), [note.id])
  assert.equal(migrated.cachePersisted, true)
  const state = JSON.parse(await readFile(stateFile, 'utf8'))
  assert.equal(state.hashAlgorithm, 'sha256')
  assert.ok(Object.values(state.files).every((fp) => fp.hash.length === 64))
})
