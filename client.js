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
[data-fg-tabs]{display:flex;gap:6px;flex-wrap:wrap;margin:2px 0 4px}
[data-fg-tab]{font:inherit;font-size:12px;padding:4px 12px;border-radius:999px;border:1px solid rgba(128,128,128,.28);background:transparent;color:inherit;cursor:pointer}
[data-fg-tab][data-active]{background:rgba(128,128,128,.14);border-color:rgba(128,128,128,.5);font-weight:600}
[data-fg-select]{font-size:12.5px;padding:4px 7px;border-radius:7px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit}
[data-frugal-dock]{display:inline-flex;align-items:center;gap:5px;font:inherit;font-size:11px;line-height:1.35;color:var(--dsw-alias-label-tertiary,#888);padding:1px 7px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,.25));background:transparent;white-space:nowrap;cursor:pointer;appearance:none}
[data-frugal-dock]:hover{border-color:var(--dsw-alias-border-l3,rgba(128,128,128,.45))}
[data-frugal-dock-label]{font-weight:600;opacity:.8}
[data-frugal-dock-chevron]{font-size:9px;opacity:.55;line-height:1}
`

    const MODES = [
      { id: 'off', label: '关闭', hint: '不注入任何规则' },
      { id: 'lean', label: '精简', hint: '默认：规则 + 折叠（阈值 12000）' },
      { id: 'task', label: '任务', hint: '完成度与准确度优先：放宽折叠、关去重、忽略字数预算' },
      { id: 'strict', label: '严格', hint: '每轮只做必要动作，汇报≤5行' },
      { id: 'adaptive', label: '自适应', hint: '按任务类型确定性调整折叠阈值：简单问答更省、Debug/测试/Git/复杂开发更保守，未知任务保守回退；不额外调用模型' },
    ]

const VERSION = '0.23.0'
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
      const [tab, setTab] = useState('basic')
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
      const updateSection = (section, patch) => setDraft((prev) => Object.assign({}, prev, {
        [section]: Object.assign({}, prev[section] || {}, patch),
      }))
      const updateFold = (patch) => updateSection('folding', patch)
      const updateDedupe = (patch) => updateSection('dedupe', patch)
      const updateCut = (patch) => updateSection('localCut', patch)
      const updateIngress = (patch) => updateSection('ingress', patch)
      const updatePolicy = (patch) => updateSection('policy', patch)
      const updateReasoningGuard = (patch) => updateSection('reasoningGuard', patch)
      const updateProject = (patch) => updateSection('project', patch)
      const updateMidTurn = (patch) => setDraft((prev) => Object.assign({}, prev, {
        localCut: Object.assign({}, prev.localCut, {
          midTurn: Object.assign({}, prev.localCut && prev.localCut.midTurn, patch),
        }),
      }))
      const updateStageFold = (patch) => updateSection('stageFold', patch)
      const updateLoop = (patch) => updateSection('loopGuard', patch)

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
      const boosted = Number(stats.boosted) || 0
      const cuts = Number(stats.cuts) || 0
      const midCuts = Number(stats.midCuts) || 0
      const cutOriginalChars = Number(stats.cutOriginalChars) || 0
      const cutSavedChars = Number(stats.cutSavedChars) || 0
      const stageFolds = Number(stats.stageFolds) || 0
      const stageFoldOriginalChars = Number(stats.stageFoldOriginalChars) || 0
      const stageFoldSavedChars = Number(stats.stageFoldSavedChars) || 0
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

        h('div', { 'data-fg-tabs': '', role: 'tablist', 'aria-label': '设置分组' },
          ...[['basic', '基础'], ['compress', '压缩'], ['protect', '保护与缓存'], ['advanced', '高级']].map(([id, label]) => h('button', {
            key: id,
            'data-fg-tab': id,
            'data-active': tab === id ? '' : undefined,
            role: 'tab',
            'aria-selected': tab === id,
            onClick: () => setTab(id),
          }, label))),

        tab === 'basic' && h(Box, { title: '档位' },
          h('div', { 'data-fg-row': '', role: 'group', 'aria-label': '节俭档位' }, MODES.map((mode) => h('button', {
            key: mode.id,
            'data-fg-btn': '',
            'data-active': draft.mode === mode.id ? '' : undefined,
            'aria-pressed': draft.mode === mode.id,
            title: mode.hint,
            onClick: () => update({ mode: mode.id }),
          }, mode.label))),
          h('span', { 'data-fg-tip': '' }, modeHint)),

        tab === 'basic' && h(Box, { title: '注入哪些成本规则' },
          h('div', { 'data-fg-hint': '' }, '勾选的规则会写进每轮的系统提示。规则是稳定文本，不会破坏前缀缓存；取消勾选会在下一步生效。'),
          h('div', { 'data-fg-rules': '' }, ruleRows)),

        tab === 'compress' && h(Box, { title: '超长工具输出折叠' },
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
            h(Rule, {
              title: '回读感知阈值',
              desc: '模型读回某份落盘原文后，同一会话、同一工具/输出类型的后续折叠阈值会在窗口内自动上调（1 次回读约为一半提升，2 次及以上为完整倍数），避免反复 fold→read；过期自动回落',
              checked: draft.folding.readbackAdaptive !== false,
              disabled: !draft.folding.enabled,
              onChange: (event) => updateFold({ readbackAdaptive: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '回读后'),
            h(Num, {
              label: '回读阈值窗口（秒）', value: draft.folding.readbackWindowSec === undefined ? 300 : draft.folding.readbackWindowSec, min: 10, max: 3600, step: 30,
              disabled: !draft.folding.enabled || draft.folding.readbackAdaptive === false,
              onChange: (value) => updateFold({ readbackWindowSec: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '秒内阈值最多上调'),
            h(Num, {
              label: '回读阈值最大倍数', value: draft.folding.readbackMaxBoost === undefined ? 2 : draft.folding.readbackMaxBoost, min: 1, max: 4, step: 1,
              disabled: !draft.folding.enabled || draft.folding.readbackAdaptive === false,
              onChange: (value) => updateFold({ readbackMaxBoost: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '倍；只影响折叠阈值，不改档位与其他参数')),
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

        tab === 'compress' && h(Box, { title: '重复输出去重' },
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

        tab === 'protect' && h(Box, { title: '循环保护（硬上限）' },
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用循环保护',
              desc: '连续多次工具结果几乎相同（忽略时间戳/数字），或同一工具连续调用超过上限时，直接拒绝下一步并结束本轮，不依赖模型自觉',
              checked: !draft.loopGuard || draft.loopGuard.enabled !== false,
              onChange: (event) => updateLoop({ enabled: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '连续'),
            h(Num, {
              label: '连续相同结果上限', value: (draft.loopGuard && draft.loopGuard.maxIdenticalResults) || 6, min: 2, max: 100, step: 1,
              disabled: !draft.loopGuard || draft.loopGuard.enabled === false,
              onChange: (value) => updateLoop({ maxIdenticalResults: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '次结果几乎相同即停止；同一工具连续调用超过'),
            h(Num, {
              label: '同一工具连续调用上限', value: (draft.loopGuard && draft.loopGuard.maxConsecutiveSameTool) || 30, min: 2, max: 200, step: 1,
              disabled: !draft.loopGuard || draft.loopGuard.enabled === false,
              onChange: (value) => updateLoop({ maxConsecutiveSameTool: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '次即停止（read/grep/glob 等批量只读工具，以及 pwsh/终端等通用执行工具豁免）')),
          h('div', { 'data-fg-hint': '' }, '命中后本轮工具结果会变成错误提示，并在下一步直接结束本轮；新的用户消息会重置计数。')),

        tab === 'compress' && h(Box, { title: '入站归档（L1，工具结果进入上下文前）' },
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用入站归档',
              desc: '在工具结果进入上下文前，把超长输出归档到磁盘，只送回一段短预览 + 落盘指针。普通输出超过动态阈值（或 minChars）、read 超过 readMaxChars、超过 largeChars 的输出都会归档；预览上限 previewChars。与 live-compact 的 ingress offload 对齐。',
              checked: Boolean(draft.ingress && draft.ingress.enabled !== false),
              onChange: (event) => update({ ingress: Object.assign({}, draft.ingress, { enabled: event.target.checked }) }),
            })),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '动态经济学阈值',
              desc: '默认开启：普通工具阈值按费率（输入/缓存读/输出）、当前上下文 token、carry 步数与回读概率 qOffload 在线估算；回读越频繁阈值越高，上下文越大阈值越低。关闭后使用固定字符阈值。',
              checked: Boolean(draft.ingress && draft.ingress.dynamic !== false),
              disabled: !draft.ingress || draft.ingress.enabled === false,
              onChange: (event) => update({ ingress: Object.assign({}, draft.ingress, { dynamic: event.target.checked }) }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '普通输出超过'),
            h(Num, {
              label: '入站归档普通输出阈值（字符）', value: (draft.ingress && draft.ingress.minChars) || 12000, min: 1000, max: 1000000, step: 1000,
              disabled: !draft.ingress || draft.ingress.enabled === false,
              onChange: (value) => update({ ingress: Object.assign({}, draft.ingress, { minChars: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符；read 超过'),
            h(Num, {
              label: '入站归档 read 阈值（字符）', value: (draft.ingress && draft.ingress.readMaxChars) || 36000, min: 1000, max: 2000000, step: 1000,
              disabled: !draft.ingress || draft.ingress.enabled === false,
              onChange: (value) => update({ ingress: Object.assign({}, draft.ingress, { readMaxChars: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符；预览上限'),
            h(Num, {
              label: '入站归档预览上限（字符）', value: (draft.ingress && draft.ingress.previewChars) || 2000, min: 400, max: 20000, step: 100,
              disabled: !draft.ingress || draft.ingress.enabled === false,
              onChange: (value) => update({ ingress: Object.assign({}, draft.ingress, { previewChars: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符')),
          h('div', { 'data-fg-hint': '' }, '归档全文保存在 $DSH_HOME/thrift-spill/，预览里带路径，可用 read 按行读回；读取 thrift-spill 原文时跳过归档，避免递归。动态经济学的费率、qOffload 等细项可在 cordis.patch.yml 的 ingress.economics 中调整。')),

        tab === 'compress' && h(Box, { title: '原地小切（历史工具结果压缩）' },
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用原地小切',
              desc: '在 agent 空闲或轮中（完整工具步之后）且上下文达到阈值时，把较旧的工具轮原地压缩成摘要卡（compaction/prune + surfaceOp.replace，不调用模型，不接管官方压缩）；最近 N 轮、错误结果和含非文本块的结果保持原样。与 live-compact 并存时自动让位。',
              checked: Boolean(draft.localCut && draft.localCut.enabled !== false),
              onChange: (event) => updateCut({ enabled: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '整轮替换为卡片',
              desc: '默认开启：把一轮完整的工具调用（助手 tool-call 消息 + 全部配对结果）整体替换成一张 user/message 卡片，单次节省更多；关闭后回退为只替换单个 tool/result。含加密/签名/redacted 推理的轮次始终跳过。',
              checked: Boolean(draft.localCut && draft.localCut.wholeTurn !== false),
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (event) => updateCut({ wholeTurn: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用轮中小切',
              desc: '在 agent 运行中、一个工具步刚完成且下一步即将开始时，若上下文达到轮中阈值，就把更旧的工具结果原地压缩；只在完整工具步之后触发，保留最近 N 轮，错误/非文本结果不动。',
              checked: Boolean(draft.localCut && draft.localCut.midTurn && draft.localCut.midTurn.enabled !== false),
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (event) => updateMidTurn({ enabled: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '轮中上下文达到'),
            h(Num, {
              label: '轮中小切启动阈值（token）', value: (draft.localCut && draft.localCut.midTurn && draft.localCut.midTurn.minTokens) || 48000, min: 1000, max: 1000000, step: 1000,
              disabled: !draft.localCut || draft.localCut.enabled === false || !draft.localCut.midTurn || draft.localCut.midTurn.enabled === false,
              onChange: (value) => updateMidTurn({ minTokens: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token 后，每轮最多切'),
            h(Num, {
              label: '每轮最多切几个结果', value: (draft.localCut && draft.localCut.midTurn && draft.localCut.midTurn.maxPerTurn) || 200, min: 1, max: 200, step: 1,
              disabled: !draft.localCut || draft.localCut.enabled === false || !draft.localCut.midTurn || draft.localCut.midTurn.enabled === false,
              onChange: (value) => updateMidTurn({ maxPerTurn: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '个结果；两次小切至少间隔'),
            h(Num, {
              label: '轮中小切最小间隔步数', value: (draft.localCut && draft.localCut.midTurn && draft.localCut.midTurn.stepGap) || 1, min: 1, max: 20, step: 1,
              disabled: !draft.localCut || draft.localCut.enabled === false || !draft.localCut.midTurn || draft.localCut.midTurn.enabled === false,
              onChange: (value) => updateMidTurn({ stepGap: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '步；每次最多切'),
            h(Num, {
              label: '轮中每次最多切几个结果', value: (draft.localCut && draft.localCut.midTurn && draft.localCut.midTurn.maxPerRun) || 50, min: 1, max: 50, step: 1,
              disabled: !draft.localCut || draft.localCut.enabled === false || !draft.localCut.midTurn || draft.localCut.midTurn.enabled === false,
              onChange: (value) => updateMidTurn({ maxPerRun: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '个结果')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '分块最小净省'),
            h(Num, {
              label: 'L2 分块最小净省 token', value: (draft.localCut && draft.localCut.chunkMin) ?? 500, min: 0, max: 1000000, step: 100,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ chunkMin: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token；分块上限'),
            h(Num, {
              label: 'L2 分块最大 token', value: (draft.localCut && draft.localCut.chunkMax) || 32000, min: 1, max: 1000000, step: 1000,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ chunkMax: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token；指针阈值'),
            h(Num, {
              label: 'L2 指针卡 token 阈值', value: (draft.localCut && draft.localCut.pointerTokens) || 0, min: 0, max: 1000000, step: 1000,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ pointerTokens: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token（0 关闭）')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '额外保留最近'),
            h(Num, {
              label: 'L2 额外保留最近轮次 token', value: (draft.localCut && draft.localCut.keepRoundTokens) || 0, min: 0, max: 1000000, step: 1000,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ keepRoundTokens: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token；大压缩停切线'),
            h(Num, {
              label: 'L2 大压缩停切线 token', value: (draft.localCut && draft.localCut.bigGate) || 650000, min: 1, max: 10000000, step: 10000,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ bigGate: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token；轮末最小净省'),
            h(Num, {
              label: 'L2 轮末最小净省 token', value: (draft.localCut && draft.localCut.turnEndMinGain) || 0, min: 0, max: 1000000, step: 100,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ turnEndMinGain: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token；官方压缩后冷却'),
            h(Num, {
              label: 'L2 官方压缩后冷却毫秒', value: (draft.localCut && draft.localCut.cooldownMs) || 0, min: 0, max: 3600000, step: 1000,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ cooldownMs: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'ms')),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '推理前缀保护',
              desc: '与 live-compact 对齐：只有 redacted_thinking、带非空签名/加密字段的推理块，或绑定 API（anthropic-messages / responses 系列）的 pi-ai v2 replayState 中带签名/redacted 的 reasoning 才受保护；普通 reasoning 文本与 openai-completions 的 replayState 不阻止压缩。',
              checked: Boolean(draft.reasoningGuard && draft.reasoningGuard.enabled !== false),
              onChange: (event) => update({ reasoningGuard: Object.assign({}, draft.reasoningGuard, { enabled: event.target.checked }) }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '保留最近'),
            h(Num, {
              label: '保留最近工具轮数', value: (draft.localCut && draft.localCut.keepRounds) || 3, min: 2, max: 20, step: 1,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ keepRounds: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '轮工具结果不动；上下文达到'),
            h(Num, {
              label: '原地小切启动阈值（token）', value: (draft.localCut && draft.localCut.minTokens) || 20000, min: 1000, max: 1000000, step: 1000,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ minTokens: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token 后，每次空闲最多切'),
            h(Num, {
              label: '每次最多切几个结果', value: (draft.localCut && draft.localCut.maxPerRun) || 50, min: 1, max: 50, step: 1,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ maxPerRun: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '个结果')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '单个结果至少'),
            h(Num, {
              label: '单结果最少字符数', value: (draft.localCut && draft.localCut.minResultChars) || 2000, min: 500, max: 200000, step: 100,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ minResultChars: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符；卡片上限'),
            h(Num, {
              label: '小切卡片最大字符数', value: (draft.localCut && draft.localCut.maxCardChars) || 900, min: 200, max: 8000, step: 50,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ maxCardChars: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符，至少要省'),
            h(Num, {
              label: '最小节省字符数', value: (draft.localCut && draft.localCut.minSavedChars) || 800, min: 100, max: 100000, step: 50,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ minSavedChars: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符才替换')),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '小切备份保留'),
            h(Num, {
              label: '小切备份保留天数', value: (draft.localCut && draft.localCut.retentionDays !== undefined) ? draft.localCut.retentionDays : 7, min: 0, max: 3650, step: 1,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ retentionDays: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '天，最多'),
            h(Num, {
              label: '小切备份最多文件数', value: (draft.localCut && draft.localCut.maxFiles !== undefined) ? draft.localCut.maxFiles : 500, min: 0, max: 100000, step: 50,
              disabled: !draft.localCut || draft.localCut.enabled === false,
              onChange: (value) => updateCut({ maxFiles: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '个文件；0 表示不限')),
          h('div', { 'data-fg-hint': '' }, '被切下的完整原文保存在 $DSH_HOME/frugal-cuts/，卡片里带路径，可用 read 按行读回。只处理当前会话 surface 中完整配对的旧工具轮；整轮模式会把助手 tool-call 消息与结果一起替换为一张 user/message 卡片，单结果模式只替换 tool/result；错误结果跳过。空闲时按上面的启动阈值触发；轮中只在完整工具步之后、下一步开始前触发，默认 48000 token、每轮最多 200 个结果、至少间隔 1 步。与 dsh-live-compact 并存时默认自动让位（检测 live_compact_context 工具或 SpineCompactionEngine）。')),

        tab === 'compress' && h(Box, { title: 'Shadow 保留/轮转' },
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '保留'),
            h(Num, {
              label: 'Shadow 保留天数', value: (draft.shadow && draft.shadow.retentionDays) ?? 7, min: 0, max: 3650, step: 1,
              onChange: (value) => update({ shadow: Object.assign({}, draft.shadow, { retentionDays: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '天；最多'),
            h(Num, {
              label: 'Shadow 最多文件数', value: (draft.shadow && draft.shadow.maxFiles) || 500, min: 0, max: 100000, step: 50,
              onChange: (value) => update({ shadow: Object.assign({}, draft.shadow, { maxFiles: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '个文件；总字节上限'),
            h(Num, {
              label: 'Shadow 总字节上限', value: (draft.shadow && draft.shadow.maxBytes) || 0, min: 0, max: 100000000000, step: 1048576,
              onChange: (value) => update({ shadow: Object.assign({}, draft.shadow, { maxBytes: value }) }),
            }),
            h('span', { 'data-fg-hint': '' }, '字节（0 不限）')),
          h('div', { 'data-fg-hint': '' }, 'Shadow 归档按内容寻址保存；启动时与每小时维护时清理过期/超量归档与孤儿 sidecar。')),

        tab === 'compress' && h(Box, { title: '阶段折叠（L3，自动 + 模型 notice）' },
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '启用阶段折叠',
              desc: '模型可通过 frugal_fold 工具查看可折叠的旧工具轮区间，并提交摘要把整段旧工具轮替换成一张摘要卡（user/message checkpoint）；支持 changes 一次提交多项、合并已有摘要卡、summary:null 删除旧摘要。保留最近 N 轮；摘要必须净省至少 minSavedTokens；旧原文备份在 frugal-cuts（带 SHA-256），可用 frugal_context 按 seq 回读。不接管官方 compaction。',
              checked: Boolean(draft.stageFold && draft.stageFold.enabled !== false),
              onChange: (event) => updateStageFold({ enabled: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '自动阶段折叠（经济学门槛）',
              desc: '默认开启：空闲时若上下文达到 autoMinTokens，自动把最旧的连续工具轮折叠成一张确定性摘要卡（不调用模型）。只有净省 token ≥ max(autoMinSavedTokens, 原段 1%, 256) 且不在冷却期才执行；可用 frugal_fold 手动补充模型摘要。',
              checked: Boolean(draft.stageFold && draft.stageFold.auto !== false),
              disabled: !draft.stageFold || draft.stageFold.enabled === false,
              onChange: (event) => updateStageFold({ auto: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '模型 fold notice',
              desc: '默认开启：上下文达到 noticeMinTokens 且存在净省足够的可折叠区间时，在请求末尾临时附加一条 notice，提示模型可单独调用 frugal_fold；不写入会话日志，模型忽略则继续回答。',
              checked: Boolean(draft.stageFold && draft.stageFold.notice === true),
              disabled: !draft.stageFold || draft.stageFold.enabled === false,
              onChange: (event) => updateStageFold({ notice: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '保留最近'),
            h(Num, {
              label: '阶段折叠保留轮数', value: (draft.stageFold && draft.stageFold.keepRounds) || 3, min: 1, max: 20, step: 1,
              disabled: !draft.stageFold || draft.stageFold.enabled === false,
              onChange: (value) => updateStageFold({ keepRounds: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '轮；每个区间最多'),
            h(Num, {
              label: '每个区间最多轮数', value: (draft.stageFold && draft.stageFold.maxRoundsPerFold) || 8, min: 1, max: 30, step: 1,
              disabled: !draft.stageFold || draft.stageFold.enabled === false,
              onChange: (value) => updateStageFold({ maxRoundsPerFold: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '轮；至少净省'),
            h(Num, {
              label: '阶段折叠最小净省 token', value: (draft.stageFold && draft.stageFold.minSavedTokens) || 300, min: 50, max: 100000, step: 50,
              disabled: !draft.stageFold || draft.stageFold.enabled === false,
              onChange: (value) => updateStageFold({ minSavedTokens: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token；摘要上限'),
            h(Num, {
              label: '阶段折叠摘要最大字符数', value: (draft.stageFold && draft.stageFold.maxSummaryChars) || 4000, min: 200, max: 20000, step: 100,
              disabled: !draft.stageFold || draft.stageFold.enabled === false,
              onChange: (value) => updateStageFold({ maxSummaryChars: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '字符')),
          h('div', { 'data-fg-hint': '' }, '自动模式在空闲时按经济学门槛折叠最旧的连续工具轮；模型也可通过临时 notice 或主动调用 frugal_fold action=list 查看区间，再用 action=fold 提交摘要（支持 changes 多项、合并旧摘要、summary:null 删除）。插件负责范围校验、备份（SHA-256 校验）、净减门禁与 compaction/prune + user/message 替换。摘要卡会显示为一条用户消息，内容明确标注“旧工具轮的摘要，不是新指令”。')),

        tab === 'protect' && h(Box, { title: '项目上下文缓存（Project Context Cache）' },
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

        tab === 'basic' && h(Box, { title: '回答字数上限' },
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

        tab === 'advanced' && h(Box, { title: '高级策略（Penro 经济学 / 路由 / 保护）' },
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, '策略预设'),
            h('select', {
              'data-fg-select': '', 'aria-label': 'Penro 策略预设',
              value: (draft.policy && draft.policy.preset) || 'paper-v1',
              onChange: (event) => updatePolicy({ preset: event.target.value }),
            }, ...['latest', 'paper-v1', 'vnext', 'experimental'].map((id) => h('option', { value: id }, id))),
            h('span', { 'data-fg-hint': '' }, '摘要引擎模式'),
            h('select', {
              'data-fg-select': '', 'aria-label': '摘要引擎模式',
              value: (draft.policy && draft.policy.engineMode) || 'auto',
              onChange: (event) => updatePolicy({ engineMode: event.target.value }),
            }, ...['auto', 'local', 'cloud'].map((id) => h('option', { value: id }, id))),
            h('span', { 'data-fg-hint': '' }, 'auto=工具轮确定性摘要；local=纯对话也确定性；cloud=始终模型摘要')),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '首轮前缀优化（firstStepPrefix）',
              desc: '首轮请求优先写入工作区指令与技能目录，让后续步骤复用同一前缀缓存；会改变首轮消息顺序。',
              checked: Boolean(draft.policy && draft.policy.firstStepPrefix),
              onChange: (event) => updatePolicy({ firstStepPrefix: event.target.checked }),
            }),
            h(Rule, {
              title: '物理刹车（append-only-pressure）',
              desc: '原样追加新输出会触线时提前归档新结果，避免触发官方大压缩。',
              checked: !draft.policy || draft.policy.brakingEnabled !== false,
              onChange: (event) => updatePolicy({ brakingEnabled: event.target.checked }),
            })),
          h('div', { 'data-fg-row': '' },
            h('span', { 'data-fg-hint': '' }, 'λ 成本倍率'),
            h(Num, {
              label: 'Penro λ 成本倍率', value: (draft.policy && draft.policy.lambda) || 1, min: 0.1, max: 10, step: 0.1,
              onChange: (value) => updatePolicy({ lambda: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '活跃工作滞回倍率'),
            h(Num, {
              label: '活跃工作滞回倍率', value: (draft.policy && draft.policy.activeWorkHysteresis) || 2, min: 1, max: 5, step: 0.1,
              onChange: (value) => updatePolicy({ activeWorkHysteresis: value }),
            }),
            h('span', { 'data-fg-hint': '' }, '推理前缀保护'),
            h('select', {
              'data-fg-select': '', 'aria-label': '推理前缀保护模式',
              value: (draft.reasoningGuard && draft.reasoningGuard.mode) || 'auto',
              onChange: (event) => updateReasoningGuard({ mode: event.target.value }),
            }, ...['auto', 'on', 'off'].map((id) => h('option', { value: id }, id))),
            h('span', { 'data-fg-hint': '' }, 'auto=仅会话含受保护推理时启用；on=始终；off=关闭')),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '错误结果入站归档',
              desc: '错误输出超过 errorMinTokens（默认 8000 token）时也走 L1 归档，保留错误摘要与落盘指针。',
              checked: !draft.ingress || draft.ingress.errorEnabled !== false,
              onChange: (event) => updateIngress({ errorEnabled: event.target.checked }),
            }),
            h('span', { 'data-fg-hint': '' }, '错误归档下限'),
            h(Num, {
              label: '错误结果归档下限（token）', value: (draft.ingress && draft.ingress.errorMinTokens) || 8000, min: 1000, max: 200000, step: 1000,
              disabled: draft.ingress && draft.ingress.errorEnabled === false,
              onChange: (value) => updateIngress({ errorMinTokens: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token')),
          h('div', { 'data-fg-row': '' },
            h(Rule, {
              title: '最近数值工具组保护',
              desc: '含数值表的最近工具轮最多保留窗口 1/8 且不超过 numericKeepMaxTokens，避免小切后无法核对数值。',
              checked: !draft.localCut || draft.localCut.protectNumericGroups !== false,
              onChange: (event) => updateCut({ protectNumericGroups: event.target.checked }),
            }),
            h('span', { 'data-fg-hint': '' }, '数值组保留上限'),
            h(Num, {
              label: '数值工具组保留上限（token）', value: (draft.localCut && draft.localCut.numericKeepMaxTokens) || 24000, min: 1000, max: 1000000, step: 1000,
              disabled: draft.localCut && draft.localCut.protectNumericGroups === false,
              onChange: (value) => updateCut({ numericKeepMaxTokens: value }),
            }),
            h('span', { 'data-fg-hint': '' }, 'token')),
          h('div', { 'data-fg-hint': '' }, 'Penro 期望值门禁：只有净省（收益 > 固定成本 + q×重做成本，活跃工作期间再乘滞回倍率）才执行小切/折叠；预设与倍率会随保存写入配置。')),

        tab === 'advanced' && h(Box, { title: '和「用量明细」联动' },
          h('div', { 'data-fg-hint': '' }, '费用与 Token usage 由 dsh-token-ledger「用量明细」插件统计，这里只引用它的今日汇总；Frugal 自身只记录压缩/去重/原文恢复等效果，不另存完整用量或计费。'),
          usageCard,
          h('div', { 'data-fg-hint': '' }, '累计折叠 ' + fmtCount(folds) + ' 次（结构化 ' + fmtCount(structured) + ' 次）、去重 ' + fmtCount(dedupes) + ' 次、原文恢复 ' + fmtCount(restores) + ' 次、回读后上调阈值 ' + fmtCount(boosted) + ' 次、原地小切 ' + fmtCount(cuts) + ' 次（其中轮中 ' + fmtCount(midCuts) + ' 次；原 ' + fmtCount(cutOriginalChars) + ' 字符，少送入 ' + fmtCount(cutSavedChars) + ' 字符）、阶段折叠 ' + fmtCount(stageFolds) + ' 次（原 ' + fmtCount(stageFoldOriginalChars) + ' 字符，少送入 ' + fmtCount(stageFoldSavedChars) + ' 字符）。'),
          h('div', { 'data-fg-hint': '' }, charSummary + '约省 ' + fmtTokens(tokensSaved) + ' Token（按约 3 字符/Token 估算，不是实际 API 账单节省）。'),
          h('div', { 'data-fg-hint': '' }, '更多花费明细在「设置 → 用量明细」。')))
    }

    // 输入框下方的节俭遥测：只读当前会话的 Frugal 自身效果统计，不是账单。
    // 默认折叠成「节俭 ▸」，点击展开完整遥测；展开状态记在 localStorage。
    const DOCK_OPEN_KEY = 'dsh-frugal-dock-open'
    function readDockOpen() {
      try { return window.localStorage.getItem(DOCK_OPEN_KEY) === '1' } catch { return false }
    }
    function FrugalDock({ sessionId }) {
      const [stats, setStats] = useState(null)
      const [live, setLive] = useState(null)
      const [layers, setLayers] = useState(null)
      const [open, setOpen] = useState(readDockOpen)
      useEffect(() => {
        if (!sessionId) return undefined
        let alive = true
        const load = async () => {
          try {
            const payload = await getJson('/frugal/api?session=' + encodeURIComponent(sessionId))
            if (alive) {
              setStats((payload.stats && payload.stats.session) || null)
              setLive(payload.live || null)
              setLayers(payload.layers || null)
            }
          } catch { /* 未启用或接口暂不可用时保持静默 */ }
        }
        void load()
        const timer = setInterval(load, 5000)
        return () => { alive = false; clearInterval(timer) }
      }, [sessionId])
      if (!sessionId || (!stats && !live)) return null
      const folds = Number(stats.folds) || 0
      const cuts = Number(stats.cuts) || 0
      const midCuts = Number(stats.midCuts) || 0
      const stageFolds = Number(stats.stageFolds) || 0
      const saved = (Number(stats.savedChars) || 0) + (Number(stats.cutSavedChars) || 0) + (Number(stats.stageFoldSavedChars) || 0)
      const contextTokens = Number(live && live.contextTokens) || 0
      const cacheHitRate = Number(live && live.cacheHitRate) || 0
      const contextText = contextTokens > 0 ? fmtTokens(contextTokens) : ''
      const cacheText = cacheHitRate > 0 ? (cacheHitRate * 100).toFixed(1) + '%' : ''
      const l1 = Number(layers && layers.l1 && layers.l1.count) || 0
      const l2 = Number(layers && layers.l2 && layers.l2.count) || 0
      const l3 = Number(layers && layers.l3 && layers.l3.count) || 0
      const title = 'Frugal 自身效果统计（非账单）：'
        + (contextText ? '当前上下文约 ' + contextText + ' Token · 缓存命中 ' + cacheText + ' · ' : '')
        + (layers ? 'L1 ' + l1 + ' 次 · L2 ' + l2 + ' 次 · L3 ' + l3 + ' 次 · ' : '')
        + ' · 折叠 ' + folds + ' 次 · 原地小切 ' + cuts + ' 次（轮中 ' + midCuts + '）· 阶段折叠 ' + stageFolds + ' 次 · 少送入 ' + fmtCount(saved) + ' 字符（约 ' + fmtTokens(Math.round(saved / 3)) + ' Token 估算）'
      const toggle = () => setOpen((value) => {
        const next = !value
        try { window.localStorage.setItem(DOCK_OPEN_KEY, next ? '1' : '0') } catch { /* ignore */ }
        return next
      })
      return h('button', { type: 'button', 'data-frugal-dock': '', title, 'aria-label': title, 'aria-expanded': open ? 'true' : 'false', onClick: toggle },
        h('span', { 'data-frugal-dock-label': '' }, '节俭'),
        h('span', { 'data-frugal-dock-chevron': '', 'aria-hidden': 'true' }, open ? '▾' : '▸'),
        open && contextText ? h('span', {}, '· 上下文 ' + contextText) : null,
        open && cacheText ? h('span', {}, '· 缓存 ' + cacheText) : null,
        open && layers ? h('span', {}, '· L1 ' + l1 + ' · L2 ' + l2 + ' · L3 ' + l3) : null,
        open && saved > 0 ? h('span', {}, '· 省 ' + fmtTokens(saved)) : null)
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
        slots.inject('conversation.composer.dock', () => slots.register(
          { name: 'conversation.composer.dock', id: 'frugal', order: 2 },
          FrugalDock))
      },
    }
  },
})
