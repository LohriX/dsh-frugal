window.__ModuleLoader__.load({
  id: 'dsh-frugal',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef } = React

    const CSS = `
[data-fg-page]{display:flex;flex-direction:column;gap:14px;padding:2px 2px 16px;max-width:980px;font-size:13px}
[data-fg-head]{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
[data-fg-title]{font-size:14px;font-weight:600}
[data-fg-sub]{font-size:12px;opacity:.6}
[data-fg-spacer]{flex:1}
[data-fg-btn]{font-size:12.5px;padding:5px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;cursor:pointer}
[data-fg-btn]:disabled{opacity:.45;cursor:not-allowed}
[data-fg-btn][data-primary]{background:var(--dsh-accent,#4b6bfb);border-color:transparent;color:#fff}
[data-fg-btn][data-active]{border-color:var(--dsh-accent,#4b6bfb);color:var(--dsh-accent,#4b6bfb);font-weight:600}
[data-fg-box]{border:1px solid rgba(128,128,128,.22);border-radius:10px;padding:12px 14px;display:flex;flex-direction:column;gap:10px}
[data-fg-box-title]{font-size:13px;font-weight:600}
[data-fg-hint]{font-size:11.5px;opacity:.55;line-height:1.65}
[data-fg-rules]{display:grid;grid-template-columns:1fr 1fr;gap:8px 14px}
@media (max-width:720px){[data-fg-rules]{grid-template-columns:1fr}}
[data-fg-rule]{display:flex;gap:9px;align-items:flex-start;padding:7px 8px;border-radius:8px;cursor:pointer;border:1px solid transparent}
[data-fg-rule]:hover{background:rgba(128,128,128,.07);border-color:rgba(128,128,128,.16)}
[data-fg-rule] input{margin:2px 0 0;accent-color:var(--dsh-accent,#4b6bfb);cursor:pointer}
[data-fg-rtitle]{font-size:12.5px;font-weight:600}
[data-fg-rdesc]{display:block;font-size:11.5px;opacity:.58;line-height:1.55;margin-top:2px}
[data-fg-row]{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
[data-fg-num]{width:92px;font-size:12.5px;padding:4px 7px;border-radius:7px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit}
[data-fg-num]:disabled,[data-fg-text]:disabled{opacity:.45;cursor:not-allowed}
[data-fg-text]{flex:1;min-width:240px;font-size:12.5px;padding:5px 8px;border-radius:7px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit}
[data-fg-cards]{display:flex;gap:10px;flex-wrap:wrap}
[data-fg-card]{flex:1;min-width:200px;border:1px solid rgba(128,128,128,.22);border-radius:10px;padding:10px 12px}
[data-fg-card-title]{font-size:12px;opacity:.62}
[data-fg-card-main]{font-size:20px;font-weight:650;margin-top:3px;font-variant-numeric:tabular-nums}
[data-fg-card-sub]{font-size:11.5px;opacity:.55;margin-top:4px;line-height:1.55}
[data-fg-msg]{font-size:12px;color:var(--dsw-alias-state-success-primary,#2f9e6b)}
[data-fg-err]{font-size:12px;color:var(--dsw-alias-state-error-primary,#c05555)}
[data-fg-tip]{font-size:11.5px;opacity:.5}
`

    const MODES = [
      { id: 'off', label: '关闭', hint: '不注入任何规则' },
      { id: 'lean', label: '精简', hint: '默认：规则 + 折叠（阈值 12000）' },
      { id: 'task', label: '任务', hint: '完成度与准确度优先：放宽折叠、关去重、忽略字数预算' },
      { id: 'strict', label: '严格', hint: '每轮只做必要动作，汇报≤5行' },
      { id: 'adaptive', label: '自适应', hint: '按任务类型确定性调整折叠阈值：简单问答更省、Debug/测试/Git/复杂开发更保守，未知任务保守回退；不额外调用模型' },
    ]

    const VERSION = '0.7.0'
    const clone = (value) => JSON.parse(JSON.stringify(value))

    async function getJson(url, init) {
      const res = await fetch(url, Object.assign({ credentials: 'same-origin' }, init))
      const json = await res.json().catch(() => null)
      if (!res.ok || !json || json.ok === false) {
        throw new Error((json && json.message) || ('HTTP ' + res.status))
      }
      return json
    }

    function splitTools(text) {
      return String(text || '').split(',').map((item) => item.trim()).filter(Boolean)
    }

    function fmtMoney(value, digits = 2, symbol = '¥') {
      const n = Number(value) || 0
      if (n !== 0 && Math.abs(n) < 0.01) return symbol + n.toFixed(4)
      return symbol + n.toFixed(digits)
    }

    function fmtTokens(value) {
      const n = Math.max(0, Number(value) || 0)
      if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B'
      if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e8 ? 0 : 2) + 'M'
      if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1) + 'K'
      return String(Math.round(n))
    }

    function fmtCount(value) {
      return Math.max(0, Math.round(Number(value) || 0)).toLocaleString('zh-CN')
    }

    function Box({ title, children }) {
      return h('div', { 'data-fg-box': '' },
        h('div', { 'data-fg-box-title': '' }, title),
        children)
    }

    function Rule({ checked, onChange, title, desc, disabled }) {
      return h('label', { 'data-fg-rule': '' },
        h('input', { type: 'checkbox', checked, onChange, disabled }),
        h('span', null,
          h('span', { 'data-fg-rtitle': '' }, title),
          h('span', { 'data-fg-rdesc': '' }, desc)))
    }

    // Number field that keeps its own text while focused: clearing it does not
    // snap to 0, and blur/Enter clamps to the allowed range.
    function Num({ label, value, min, max, step, disabled, onChange, integer = true }) {
      const [text, setText] = useState(String(value))
      const [focused, setFocused] = useState(false)
      useEffect(() => {
        if (!focused) setText(String(value))
      }, [value, focused])
      const commit = () => {
        const parsed = Number(text)
        const candidate = Number.isFinite(parsed) ? (integer ? Math.round(parsed) : parsed) : min
        const next = Math.min(max, Math.max(min, candidate))
        setText(String(next))
        onChange(next)
      }
      return h('input', {
        'data-fg-num': '', type: 'number', min, max, step, disabled,
        'aria-label': label,
        value: text,
        onFocus: () => setFocused(true),
        onChange: (event) => setText(event.target.value),
        onBlur: () => { setFocused(false); commit() },
        onKeyDown: (event) => { if (event.key === 'Enter') event.currentTarget.blur() },
      })
    }

    function Page() {
      const [data, setData] = useState(null)
      const [draft, setDraft] = useState(null)
      const [exemptText, setExemptText] = useState('')
      const [ignoreText, setIgnoreText] = useState('')
      const [usage, setUsage] = useState(null)
      const [busy, setBusy] = useState(false)
      const [saving, setSaving] = useState(false)
      const [message, setMessage] = useState('')
      const [error, setError] = useState('')
      const timer = useRef(null)

      useEffect(() => () => {
        if (timer.current) clearTimeout(timer.current)
      }, [])

      // 「用量明细」是独立插件；这里只读取它已有的汇总做联动，不复制其采集/计费实现。
      const loadUsage = useCallback(async () => {
        try {
          setUsage(await getJson('/token-ledger/api?days=1'))
        } catch {
          // 未安装/未启用用量明细插件时仅隐藏其卡片，不影响 Frugal 设置与自身统计。
          setUsage(null)
        }
      }, [])

      const load = useCallback(async (retry = 1) => {
        setBusy(true)
        setError('')
        try {
          const payload = await getJson('/frugal/api')
          setData(payload)
          setDraft(clone(payload.settings))
          setExemptText((payload.settings.folding.exemptTools || []).join(', '))
          setIgnoreText(((payload.settings.project && payload.settings.project.ignoreDirs) || []).join(', '))
        } catch (err) {
          if (retry > 0) {
            await new Promise((resolve) => setTimeout(resolve, 800))
            return load(retry - 1)
          }
          setError('读取设置失败：' + String((err && err.message) || err))
        } finally {
          setBusy(false)
        }
      }, [])

      useEffect(() => {
        load()
        loadUsage()
      }, [load, loadUsage])

      const update = (patch) => setDraft((prev) => Object.assign({}, prev, patch))
      const updateFold = (patch) => setDraft((prev) => Object.assign({}, prev, {
        folding: Object.assign({}, prev.folding, patch),
      }))
      const updateDedupe = (patch) => setDraft((prev) => Object.assign({}, prev, {
        dedupe: Object.assign({}, prev.dedupe, patch),
      }))

      const withExempt = (settings) => Object.assign({}, settings, {
        folding: Object.assign({}, settings.folding, { exemptTools: splitTools(exemptText) }),
      })
      const serialize = (settings) => {
        const next = withExempt(settings)
        return Object.assign({}, next, {
          project: Object.assign({}, next.project || {}, { ignoreDirs: splitTools(ignoreText) }),
        })
      }

      const save = async (override) => {
        if (!draft || !data || !data.canEdit) return false
        // A click handler passes the React event here; only accept a plain settings object.
        const source = override && typeof override === 'object' && !('nativeEvent' in override) ? override : draft
        const payloadSettings = serialize(source)
        setSaving(true)
        setMessage('')
        setError('')
        if (timer.current) clearTimeout(timer.current)
        try {
          const payload = await getJson('/frugal/api', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ settings: payloadSettings }),
          })
          const saved = payload.settings
          setData((prev) => (prev ? Object.assign({}, prev, { settings: saved }) : prev))
          setDraft(clone(saved))
          setExemptText((saved.folding.exemptTools || []).join(', '))
          setIgnoreText(((saved.project && saved.project.ignoreDirs) || []).join(', '))
          setMessage('已保存，插件已重载')
          // Refresh only the counters; do not clobber edits made in the meantime.
          timer.current = setTimeout(async () => {
            try {
              const fresh = await getJson('/frugal/api')
              setData((prev) => (prev ? Object.assign({}, prev, { stats: fresh.stats, canEdit: fresh.canEdit }) : prev))
            } catch { /* the page still holds the saved values */ }
            await loadUsage()
          }, 1800)
          return true
        } catch (err) {
          setError('保存失败：' + String((err && err.message) || err))
          return false
        } finally {
          setSaving(false)
        }
      }

      // One-click rollback when folding looks like it is hurting the task.
      const conservative = () => {
        if (!draft) return
        const preset = clone(draft)
        preset.folding.enabled = true
        preset.folding.maxToolChars = Math.max(20000, preset.folding.maxToolChars || 0)
        preset.dedupe.enabled = false
        setDraft(preset)
        void save(preset)
      }

      const reset = () => {
        if (!data) return
        setDraft(clone(data.settings))
        setExemptText((data.settings.folding.exemptTools || []).join(', '))
        setIgnoreText(((data.settings.project && data.settings.project.ignoreDirs) || []).join(', '))
        setMessage('')
        setError('')
      }

      const retry = () => { load(0); loadUsage() }

      if (!data || !draft) {
        return h('div', { 'data-fg-page': '' },
          error
            ? h('div', { 'data-fg-row': '' },
                h('span', { 'data-fg-err': '', role: 'alert' }, error),
                h('button', { 'data-fg-btn': '', disabled: busy, onClick: retry }, '重试'))
            : h('div', { 'data-fg-tip': '' }, busy ? '读取中…' : '没有读到插件设置。'))
      }

      if (!Array.isArray(data.rules) || !draft.rules || !draft.folding || !draft.dedupe) {
        return h('div', { 'data-fg-page': '' },
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-err': '', role: 'alert' }, '插件返回的数据不完整，可能是版本不匹配。'),
            h('button', { 'data-fg-btn': '', disabled: busy, onClick: retry }, '重试')))
      }

      const dirty = JSON.stringify(serialize(draft)) !== JSON.stringify(serialize(data.settings))
      const enabledRules = data.rules.filter((rule) => draft.rules[rule.id]).length
      const totals = (usage && usage.totals) || null
      const rows = Array.isArray(usage && usage.rows) ? usage.rows : []
      const cacheHit = totals && (totals.uncached + totals.cacheRead) > 0
        ? totals.cacheRead / (totals.uncached + totals.cacheRead)
        : null
      const priciest = rows.slice().sort((a, b) => (b.cost || 0) - (a.cost || 0))[0]
      const usageCard = totals
        ? h('div', { 'data-fg-cards': '' },
            h('div', { 'data-fg-card': '' },
              h('div', { 'data-fg-card-title': '' }, '今天'),
              h('div', { 'data-fg-card-main': '' }, '≈ ' + fmtMoney(totals.cost, 2)),
              h('div', { 'data-fg-card-sub': '' }, rows.length + ' 轮 · 缓存命中 ' + (cacheHit === null ? '—' : Math.round(cacheHit * 100) + '%'))),
            h('div', { 'data-fg-card': '' },
              h('div', { 'data-fg-card-title': '' }, '平均每步'),
              h('div', { 'data-fg-card-main': '' }, totals.avgStepText || '—'),
              h('div', { 'data-fg-card-sub': '' }, '今天共 ' + (totals.durationText || '—'))),
            h('div', { 'data-fg-card': '' },
              h('div', { 'data-fg-card-title': '' }, '最贵的一步'),
              h('div', { 'data-fg-card-main': '' }, priciest ? '≈ ' + fmtMoney(priciest.cost, 4) : '—'),
              h('div', { 'data-fg-card-sub': '' }, priciest
                ? (priciest.title || priciest.session) + ' · 第 ' + priciest.turn + ' 轮' + (priciest.durationText ? ' · ' + priciest.durationText : '')
                : '今天还没有调用记录')))
        : h('div', { 'data-fg-hint': '' }, '没读到「用量明细」的数据：确认 dsh-token-ledger 已安装并启用，或点右上角重新加载。')

      // Frugal 只展示自身作用过的工具输出字符/次数；不是第二套 Token usage 或 API 费用账单。
      const stats = data.stats || {}
      const folds = Number(stats.folds) || 0
      const dedupes = Number(stats.dedupes) || 0
      const structured = Number(stats.structured) || 0
      const restores = Number(stats.restores) || 0
      const originalChars = Number(stats.originalChars) || 0
      const finalChars = Number(stats.finalChars) || 0
      const savedChars = Number(stats.savedChars ?? stats.chars) || 0
      const tokensSaved = Number(stats.tokensSaved) || 0
      const charSummary = savedChars > 0 && finalChars === 0
        ? '旧版统计仅记录少送入上下文 ' + fmtCount(savedChars) + ' 字符，原始/最终字符不可还原；'
        : '工具文本字符：原始 ' + fmtCount(originalChars) + ' → 最终 ' + fmtCount(finalChars) + '；少送入上下文 ' + fmtCount(savedChars) + ' 字符；'
      const modeHint = draft.mode === 'off'
        ? '关闭后系统提示不再追加规则'
        : draft.mode === 'task'
          ? '任务模式：折叠阈值强制 ≥20000、关去重、忽略字数预算；「回答短而有用」不注入，优先完成度与准确度'
          : draft.mode === 'strict'
            ? '严格档会额外要求每轮只做必要动作，代码任务别用'
            : draft.mode === 'adaptive'
              ? '自适应：简单问答/数据分析更早折叠，网页修改适度，多文件重构/Debug/测试/Git/复杂项目/未知任务更保守；根据最新任务文本、工具名、参数、输出类型与失败状态确定性分类，不调用模型'
              : '精简档：规则 + 折叠（默认阈值 12000，去重默认关）'
      const taskLocked = draft.mode === 'task'

      const ruleRows = data.rules.map((rule) => h(Rule, {
        key: rule.id,
        title: rule.zh,
        desc: taskLocked && rule.id === 'output' ? rule.descZh + '（任务模式下不注入）' : rule.descZh,
        disabled: taskLocked && rule.id === 'output',
        checked: Boolean(draft.rules[rule.id]),
        onChange: (event) => {
          const next = event.target.checked
          setDraft((prev) => Object.assign({}, prev, {
            rules: Object.assign({}, prev.rules, { [rule.id]: next }),
          }))
        },
      }))

      return h('div', { 'data-fg-page': '' },
        h('div', { 'data-fg-head': '' },
          h('span', { 'data-fg-title': '' }, '节俭纪律'),
          h('span', { 'data-fg-sub': '' }, 'v' + VERSION),
          h('span', { 'data-fg-sub': '' }, '已启用 ' + enabledRules + '/' + data.rules.length + ' 条规则'),
          h('span', { 'data-fg-spacer': '' }),
          h('button', { 'data-fg-btn': '', disabled: busy || saving, onClick: retry, title: '从插件重新读取设置并刷新用量；会丢弃未保存改动' }, busy ? '读取中…' : '重新加载')),

        h(Box, { title: '档位' },
          h('div', { 'data-fg-row': '', role: 'group', 'aria-label': '节俭档位' }, MODES.map((mode) => h('button', {
            key: mode.id,
            'data-fg-btn': '',
            'data-active': draft.mode === mode.id ? '' : undefined,
            'aria-pressed': draft.mode === mode.id,
            title: mode.hint,
            onClick: () => update({ mode: mode.id }),
          }, mode.label))),
          h('span', { 'data-fg-tip': '' }, modeHint)),

        h(Box, { title: '注入哪些成本规则' },
          h('div', { 'data-fg-hint': '' }, '勾选的规则会写进每轮的系统提示。规则是稳定文本，不会破坏前缀缓存；取消勾选会在下一步生效。'),
          h('div', { 'data-fg-rules': '' }, ruleRows)),

        h(Box, { title: '超长工具输出折叠' },
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用折叠',
              desc: '超过阈值时按类型选用结构化策略或行级保头尾，中间落盘，模型需要时按行读回',
              checked: Boolean(draft.folding.enabled),
              onChange: (event) => updateFold({ enabled: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用结构化折叠',
              desc: 'JSON 按字段结构、CSV 保留表头/统计/异常行、Git diff 保留文件/统计/关键差异、测试报告保留失败与堆栈、HTML 按 DOM、源码保留导入与签名；关闭后全部回退行级折叠',
              checked: draft.folding.structured !== false,
              disabled: !draft.folding.enabled,
              onChange: (event) => updateFold({ structured: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '超过'),
            h(Num, {
              label: '折叠阈值（字符）', value: draft.folding.maxToolChars, min: 500, max: 1000000, step: 500,
              disabled: !draft.folding.enabled || taskLocked,
              onChange: (value) => updateFold({ maxToolChars: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符时折叠；保留开头'),
            h(Num, {
              label: '保留开头行数', value: draft.folding.headLines, min: 4, max: 200, step: 1,
              disabled: !draft.folding.enabled || taskLocked,
              onChange: (value) => updateFold({ headLines: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '行、结尾'),
            h(Num, {
              label: '保留结尾行数', value: draft.folding.tailLines, min: 0, max: 100, step: 1,
              disabled: !draft.folding.enabled || taskLocked,
              onChange: (value) => updateFold({ tailLines: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '行')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '从被折叠的中间最多保留'),
            h(Num, {
              label: '保留错误行上限', value: draft.folding.maxErrorLines, min: 0, max: 100, step: 1,
              disabled: !draft.folding.enabled || taskLocked,
              onChange: (value) => updateFold({ maxErrorLines: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '条错误行（匹配 error/failed/panic/timeout/warn 等）')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '豁免工具'),
            h('input', {
              'data-fg-text': '',
              'aria-label': '不折叠的工具名，逗号分隔',
              value: exemptText,
              disabled: !draft.folding.enabled,
              placeholder: 'read, todo_write, ask_user_question',
              onChange: (event) => setExemptText(event.target.value),
            }),
            h('span', { 'data-fg-hint': '' }, '逗号分隔；read 自带 offset/limit，默认不折')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '原文保留'),
            h(Num, {
              label: '原文保留天数', value: draft.spill.retentionDays, min: 0, max: 3650, step: 1,
              onChange: (value) => update({ spill: Object.assign({}, draft.spill, { retentionDays: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '天，最多保留'),
            h(Num, {
              label: '原文最多保留文件数', value: draft.spill.maxFiles, min: 0, max: 100000, step: 50,
              onChange: (value) => update({ spill: Object.assign({}, draft.spill, { maxFiles: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '个文件；0 表示不限，启动时和每小时清理一次')),
          taskLocked ? h('div', { 'data-fg-hint': '' }, '任务模式：数值被锁定为上限值（阈值 ≥20000、头 80 行、尾 30 行、错误行 40），切回精简/严格可改。') : null),

        h(Box, { title: '重复输出去重' },
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用去重',
              desc: taskLocked ? '任务模式强制关闭去重' : draft.mode === 'adaptive' ? '自适应模式下 Debug、多文件重构、数据分析、复杂项目、Git 操作及未知保守任务会强制关闭去重；简单问答和网页修改沿用此开关' : '同一会话内、窗口内输出完全相同，且前一份未被折叠时，替换成引用',
              disabled: taskLocked,
              checked: Boolean(draft.dedupe.enabled),
              onChange: (event) => updateDedupe({ enabled: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '去重窗口'),
            h(Num, {
              label: '去重窗口（秒）', value: draft.dedupe.windowSec, min: 0, max: 3600, step: 10,
              disabled: !draft.dedupe.enabled || taskLocked,
              onChange: (value) => updateDedupe({ windowSec: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '秒；0 表示关闭。只在前一份仍完整时生效，避免丢信息'))),

        h(Box, { title: '项目上下文缓存（Project Context Cache）' },
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用项目上下文缓存',
              desc: '缓存项目结构、文件 hash、组件/依赖关系与已确认知识；文件变化后自动废弃受影响摘要，过期代码不作为证据。通过 project_context 工具读写。',
              checked: Boolean(draft.project && draft.project.enabled),
              onChange: (event) => update({ project: Object.assign({}, draft.project, { enabled: event.target.checked }) }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '最多索引'),
            h(Num, {
              label: '最多索引文件数', value: (draft.project && draft.project.maxFiles) || 3000, min: 100, max: 20000, step: 100,
              disabled: !draft.project || !draft.project.enabled,
              onChange: (value) => update({ project: Object.assign({}, draft.project, { maxFiles: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '个文件；单个文件解析上限'),
            h(Num, {
              label: '单文件字节上限', value: (draft.project && draft.project.maxFileBytes) || 524288, min: 1024, max: 10485760, step: 65536,
              disabled: !draft.project || !draft.project.enabled,
              onChange: (value) => update({ project: Object.assign({}, draft.project, { maxFileBytes: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '字节')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '忽略目录'),
            h('input', {
              'data-fg-text': '', type: 'text',
              'aria-label': '项目索引忽略的目录名，逗号分隔',
              value: ignoreText,
              disabled: !draft.project || !draft.project.enabled,
              placeholder: 'node_modules, .git, dist, build, .dsh',
              onChange: (event) => setIgnoreText(event.target.value),
            }),
            h('span', { 'data-fg-hint': '' }, '目录名逗号分隔，不进入子目录')),
          h('div', { 'data-fg-hint': '' }, '首次在某个项目使用 project_context 的 get 时建立索引；之后每次读取都按内容 hash 校验并自动失效受影响摘要。跨会话按项目根目录持久化，不保存旧代码全文。')),

        h(Box, { title: '回答字数上限' },
          h('div', { 'data-fg-row': '' },
            h(Num, {
              label: '回答字数上限', value: draft.answerBudgetChars, min: 0, max: 100000, step: 50,
              disabled: taskLocked,
              onChange: (value) => update({ answerBudgetChars: value }),
            }),
            h('span', { 'data-fg-hint': '' }, taskLocked ? '任务模式忽略字数预算' : '0 表示不限制；也可以临时用 /frugal budget 300 只影响当前会话'))),

        h('div', { 'data-fg-row': '' },
          h('button', { 'data-fg-btn': '', 'data-primary': '', disabled: saving || !dirty || !data.canEdit, onClick: () => save() }, saving ? '保存中…' : '保存'),
          h('button', { 'data-fg-btn': '', disabled: saving || !dirty, onClick: reset }, '撤销改动'),
          h('button', {
            'data-fg-btn': '',
            disabled: saving || !data.canEdit,
            title: '关掉重复输出去重，折叠阈值提到 20000 字符，保留 read 豁免',
            onClick: conservative,
          }, '保守模式'),
          dirty ? h('span', { 'data-fg-tip': '' }, '有未保存改动') : null,
          message ? h('span', { 'data-fg-msg': '', role: 'status', 'aria-live': 'polite' }, message) : null,
          error ? h('span', { 'data-fg-err': '', role: 'alert' }, error) : null,
          h('span', { 'data-fg-spacer': '' }),
          !data.canEdit ? h('span', { 'data-fg-err': '' }, '当前 profile 没有配置编辑服务，只能改 cordis.patch.yml') : null),

        h(Box, { title: '和「用量明细」联动' },
          h('div', { 'data-fg-hint': '' }, '费用与 Token usage 由 dsh-token-ledger「用量明细」插件统计，这里只引用它的今日汇总；Frugal 自身只记录压缩/去重/原文恢复等效果，不另存完整用量或计费。'),
          usageCard,
          h('div', { 'data-fg-hint': '' }, '累计折叠 ' + fmtCount(folds) + ' 次（结构化 ' + fmtCount(structured) + ' 次）、去重 ' + fmtCount(dedupes) + ' 次、原文恢复 ' + fmtCount(restores) + ' 次。'),
          h('div', { 'data-fg-hint': '' }, charSummary + '约省 ' + fmtTokens(tokensSaved) + ' Token（按约 3 字符/Token 估算，不是实际 API 账单节省）。'),
          h('div', { 'data-fg-hint': '' }, '更多花费明细在「设置 → 用量明细」。')))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.setAttribute('data-plugin-css', 'dsh-frugal')
        style.textContent = CSS
        document.head.appendChild(style)
        try { ctx.effect(() => () => style.remove(), 'dsh-frugal: styles') } catch { /* ignore */ }
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register(
          { name: 'settings.section', id: 'frugal', order: 34, label: '节俭纪律（省 Token）' },
          () => h(Page)))
      },
    }
  },
})
