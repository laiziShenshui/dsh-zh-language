/**
 * dsh-zh-language —— Web 设置页（settings.section）
 * 1) 自动审理：强制中文思考开关、自动审理开关、主动英文的持久策略与阈值，保存即生效；
 * 2) 最近审理记录：查看每轮审理的英文量、占比、结果与原因；
 * 3) 用户自定义白名单：查看 / 新增 / 删除。
 * 通过 Host 暴露的 /api/zh-language/* 路由读写，跨端一致。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-zh-language',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useState } = React
    const NS = 'dsh-zh-language'

    const API = '/api/zh-language/whitelist'
    const CONFIG_API = '/api/zh-language/config'

    const POLICY_OPTIONS = [
      { value: 'ask', label: '每次按证据自动审理，拿不准时询问我' },
      { value: 'force', label: '总是自动强制中文（不再询问）' },
      { value: 'allow', label: '不再询问（默认放行，仅记录）' },
    ]

    function Section(props) {
      const [terms, setTerms] = useState([])
      const [value, setValue] = useState('')
      const [error, setError] = useState('')
      const [busy, setBusy] = useState(false)
      const [config, setConfig] = useState(null)
      const [reviews, setReviews] = useState([])
      const [outcomes, setOutcomes] = useState({})
      const [saved, setSaved] = useState('')
      const [savingConfig, setSavingConfig] = useState(false)

      const loadTerms = useCallback(async () => {
        try {
          const res = await fetch(API, { credentials: 'same-origin' })
          const data = await res.json()
          if (data && data.ok) setTerms(Array.isArray(data.terms) ? data.terms : [])
          else setError(data && data.error ? data.error : '读取失败')
        } catch (err) {
          setError('无法连接插件服务：' + String(err && err.message || err))
        }
      }, [])

      const loadConfig = useCallback(async () => {
        try {
          const res = await fetch(CONFIG_API, { credentials: 'same-origin' })
          const data = await res.json()
          if (data && data.ok) {
            setConfig(data.config || null)
            setReviews(Array.isArray(data.reviews) ? data.reviews : [])
            setOutcomes(data.outcomes || {})
          } else {
            setError(data && data.error ? data.error : '读取配置失败')
          }
        } catch (err) {
          setError('无法连接插件服务：' + String(err && err.message || err))
        }
      }, [])

      const loadAll = useCallback(() => {
        setError('')
        loadTerms()
        loadConfig()
      }, [loadTerms, loadConfig])

      useEffect(() => { loadAll() }, [loadAll])

      const mutate = useCallback(async (op, term) => {
        setError('')
        setBusy(true)
        try {
          const res = await fetch(API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ op, value: term }),
          })
          const data = await res.json()
          if (data && data.ok) {
            setTerms(Array.isArray(data.terms) ? data.terms : [])
            if (op === 'add') setValue('')
          } else {
            setError(data && data.error ? data.error : '操作失败')
          }
        } catch (err) {
          setError('无法连接插件服务：' + String(err && err.message || err))
        } finally {
          setBusy(false)
        }
      }, [])

      const onSubmit = (e) => {
        if (e) e.preventDefault()
        if (busy) return
        mutate('add', value)
      }

      const updateConfig = (key, next) => {
        setSaved('')
        setConfig((current) => ({ ...(current || {}), [key]: next }))
      }

      const saveConfig = useCallback(async () => {
        if (!config || savingConfig) return
        setError('')
        setSaved('')
        setSavingConfig(true)
        try {
          const patch = {
            forceChineseThinking: !!config.forceChineseThinking,
            autoReview: !!config.autoReview,
            activeEnglishPolicy: String(config.activeEnglishPolicy || 'ask'),
            activeEnglishMinChars: Number(config.activeEnglishMinChars),
            activeEnglishOwnRatio: Number(config.activeEnglishOwnRatio),
            activeEnglishAskUser: !!config.activeEnglishAskUser,
            activeEnglishCheckOutput: !!config.activeEnglishCheckOutput,
            autoReviewForceOwnRatio: Number(config.autoReviewForceOwnRatio),
            autoReviewMinCharFactor: Number(config.autoReviewMinCharFactor),
            detectMath: config.detectMath !== false,
            mathMinSymbols: Number(config.mathMinSymbols || 1),
            loopDetection: config.loopDetection !== false,
            loopMinRepeats: Number(config.loopMinRepeats || 2),
            loopMaxStrips: Number(config.loopMaxStrips || 3),
            tokenSaver: config.tokenSaver !== false,
          }
          const res = await fetch(CONFIG_API, {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ patch }),
          })
          const data = await res.json()
          if (data && data.ok) {
            setConfig(data.config || config)
            setSaved('已保存并立即生效')
          } else {
            setError(data && data.error ? data.error : '保存配置失败')
          }
        } catch (err) {
          setError('无法连接插件服务：' + String(err && err.message || err))
        } finally {
          setSavingConfig(false)
        }
      }, [config, savingConfig])

      const styles = `
        .zg-wrap{display:flex;flex-direction:column;gap:12px;max-width:720px;font-family:var(--dsw-font-family)}
        .zg-title{font-size:16px;font-weight:600;color:var(--dsw-alias-label-primary)}
        .zg-subtitle{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary);margin-top:4px}
        .zg-desc{font-size:13px;color:var(--dsw-alias-label-secondary);line-height:1.6}
        .zg-form{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
        .zg-input{flex:1 1 260px;min-width:0;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary)}
        .zg-btn{padding:6px 12px;border-radius:8px;border:0;cursor:pointer;background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
        .zg-btn:disabled{opacity:.5;cursor:default}
        .zg-error{font-size:12px;color:var(--dsw-alias-state-error-primary)}
        .zg-ok{font-size:12px;color:var(--dsw-alias-state-success-primary,#2e7d32)}
        .zg-list{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:6px}
        .zg-item{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1)}
        .zg-term{font-family:var(--dsw-font-mono,monospace);font-size:13px;color:var(--dsw-alias-label-primary)}
        .zg-del{padding:3px 8px;border-radius:6px;border:0;cursor:pointer;background:transparent;color:var(--dsw-alias-state-error-primary)}
        .zg-empty{font-size:13px;color:var(--dsw-alias-label-secondary)}
        .zg-card{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1)}
        .zg-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
        .zg-label{font-size:13px;color:var(--dsw-alias-label-primary);display:flex;gap:6px;align-items:center}
        .zg-select,.zg-num{padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px}
        .zg-num{width:84px}
        .zg-review{display:flex;flex-direction:column;gap:2px;font-size:12px;color:var(--dsw-alias-label-secondary);padding:4px 0;border-bottom:1px dashed var(--dsw-alias-border-l1)}
        .zg-review-head{color:var(--dsw-alias-label-primary)}
      `

      const row = (label, control) => h('label', { className: 'zg-label' }, label, control)
      const cfg = config || {}

      return h('div', { className: 'zg-wrap' },
        h('style', null, styles),
        h('div', { className: 'zg-title' }, '强制中文思考'),
        h('p', { className: 'zg-desc' },
          '在 AI 思考过程中强制使用简体中文（仅保留必要的技术标识符与缩写）。自动审理机制会在发现“AI 主动使用英文”时，先自动确认是否强制中文：证据明确 → 自动强制并请求用中文重新思考；拿不准 → 交由你选择。',
        ),
        error ? h('div', { className: 'zg-error' }, error) : null,
        h('div', { className: 'zg-card' },
          h('div', { className: 'zg-subtitle' }, '自动审理设置'),
          !config
            ? h('div', { className: 'zg-empty' }, '加载中…')
            : [
              h('div', { className: 'zg-row', key: 'toggles' },
                h('label', { className: 'zg-label' },
                  h('input', {
                    type: 'checkbox',
                    checked: !!cfg.forceChineseThinking,
                    onChange: (e) => updateConfig('forceChineseThinking', e.target.checked),
                  }),
                  '强制要求 AI 使用中文思考',
                ),
                h('label', { className: 'zg-label' },
                  h('input', {
                    type: 'checkbox',
                    checked: !!cfg.autoReview,
                    onChange: (e) => updateConfig('autoReview', e.target.checked),
                  }),
                  '启用自动审理',
                ),
              ),
              h('div', { className: 'zg-row', key: 'policy' },
                h('span', { className: 'zg-label' }, '主动英文的持久策略'),
                h('select', {
                  className: 'zg-select',
                  value: cfg.activeEnglishPolicy || 'ask',
                  onChange: (e) => updateConfig('activeEnglishPolicy', e.target.value),
                }, POLICY_OPTIONS.map((o) => h('option', { key: o.value, value: o.value }, o.label))),
              ),
              h('div', { className: 'zg-row', key: 'thresholds' },
                row('最少字母数 ', h('input', {
                  className: 'zg-num', type: 'number', min: 1, max: 10000,
                  value: cfg.activeEnglishMinChars ?? '',
                  onChange: (e) => updateConfig('activeEnglishMinChars', e.target.value),
                })),
                row('自主占比下限 ', h('input', {
                  className: 'zg-num', type: 'number', min: 0, max: 1, step: 0.05,
                  value: cfg.activeEnglishOwnRatio ?? '',
                  onChange: (e) => updateConfig('activeEnglishOwnRatio', e.target.value),
                })),
                row('自动强制占比 ', h('input', {
                  className: 'zg-num', type: 'number', min: 0, max: 1, step: 0.05,
                  value: cfg.autoReviewForceOwnRatio ?? '',
                  onChange: (e) => updateConfig('autoReviewForceOwnRatio', e.target.value),
                })),
                row('自动强制倍数 ', h('input', {
                  className: 'zg-num', type: 'number', min: 1, max: 20, step: 0.5,
                  value: cfg.autoReviewMinCharFactor ?? '',
                  onChange: (e) => updateConfig('autoReviewMinCharFactor', e.target.value),
                })),
                row('数学最少符号数 ', h('input', {
                  className: 'zg-num', type: 'number', min: 1, max: 1000, step: 1,
                  value: cfg.mathMinSymbols ?? '',
                  onChange: (e) => updateConfig('mathMinSymbols', e.target.value),
                })),
              ),
              h('div', { className: 'zg-row', key: 'checkboxes' },
                h('label', { className: 'zg-label' },
                  h('input', {
                    type: 'checkbox',
                    checked: !!cfg.activeEnglishAskUser,
                    onChange: (e) => updateConfig('activeEnglishAskUser', e.target.checked),
                  }),
                  '拿不准时询问我',
                ),
                h('label', { className: 'zg-label' },
                  h('input', {
                    type: 'checkbox',
                    checked: !!cfg.activeEnglishCheckOutput,
                    onChange: (e) => updateConfig('activeEnglishCheckOutput', e.target.checked),
                  }),
                  '同时检查最终输出',
                ),
                h('label', { className: 'zg-label' },
                  h('input', {
                    type: 'checkbox',
                    checked: cfg.detectMath !== false,
                    onChange: (e) => updateConfig('detectMath', e.target.checked),
                  }),
                  '检测数学运算与符号（不计入英文）',
                ),
                h('label', { className: 'zg-label' },
                  h('input', {
                    type: 'checkbox',
                    checked: cfg.loopDetection !== false,
                    onChange: (e) => updateConfig('loopDetection', e.target.checked),
                  }),
                  '自动删除循环思考（只保留一次）',
                ),
                h('label', { className: 'zg-label' },
                  h('input', {
                    type: 'checkbox',
                    checked: cfg.tokenSaver !== false,
                    onChange: (e) => updateConfig('tokenSaver', e.target.checked),
                  }),
                  '省 token（缓存复用重复判定，不改结论）',
                ),
              ),
              h('div', { className: 'zg-row', key: 'actions' },
                h('button', { className: 'zg-btn', type: 'button', disabled: savingConfig, onClick: saveConfig },
                  savingConfig ? '保存中…' : '保存配置'),
                h('span', { className: 'zg-desc' },
                  '自动强制标准：自主英文 ≥ 最少字母数 × 自动强制倍数，且自主占比 ≥ 自动强制占比。'),
                saved ? h('span', { className: 'zg-ok' }, saved) : null,
              ),
            ],
        ),
        h('div', { className: 'zg-card' },
          h('div', { className: 'zg-row' },
            h('div', { className: 'zg-subtitle' }, '最近审理记录'),
            h('button', { className: 'zg-btn', type: 'button', onClick: loadAll }, '刷新'),
          ),
          reviews.length === 0
            ? h('div', { className: 'zg-empty' }, '暂无审理记录。')
            : h('div', null, reviews.slice().reverse().map((r, index) => h('div', { className: 'zg-review', key: `${r.at}-${index}` },
              h('div', { className: 'zg-review-head' },
                `${outcomes[r.outcome] || r.outcome} · 自主英文 ${r.ownChars} 字母 / 占比 ${(Number(r.ownRatio) * 100).toFixed(0)}% · ${new Date(r.at).toLocaleString()}`),
              h('div', null, r.reason || ''),
            ))),
        ),
        h('div', { className: 'zg-title', style: { fontSize: '14px', marginTop: '8px' } }, '强制中文思考 · 用户白名单'),
        h('p', { className: 'zg-desc' },
          '在此添加术语后，插件思考过程中的英文占比统计会自动放行这些词。条目仅允许字母、数字、下划线、连字符和点，不区分大小写；添加或删除后立即生效，并持久保存，重载插件后仍在。内置与默认白名单不受影响。',
        ),
        h('form', { className: 'zg-form', onSubmit },
          h('input', {
            className: 'zg-input',
            value: value,
            placeholder: '输入术语，例如 MyTerm',
            onChange: (e) => setValue(e.target.value),
          }),
          h('button', { className: 'zg-btn', type: 'submit', disabled: busy }, busy ? '处理中…' : '添加'),
          h('button', { className: 'zg-btn', type: 'button', disabled: busy, onClick: loadTerms }, '刷新白名单'),
        ),
        terms.length === 0
          ? h('div', { className: 'zg-empty' }, '当前没有用户自定义条目。')
          : h('ul', { className: 'zg-list' }, terms.map((term) =>
            h('li', { className: 'zg-item', key: term },
              h('span', { className: 'zg-term' }, term),
              h('button', { className: 'zg-del', type: 'button', disabled: busy, onClick: () => mutate('remove', term) }, '删除'),
            ),
          )),
      )
    }

    return {
      name: '@local/dsh-zh-language',
      // 声明 slots 依赖：Cordis 会在服务就绪后再调用 apply。此前用 ctx.get('slots')
      // 在服务未就绪时直接 return，导致设置页的专属分栏整体消失。
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('settings.section', () =>
          ctx.slots.register(
            { name: 'settings.section', id: 'dsh-zh-language.settings', order: 60, label: '强制中文思考' },
            (props) => h(Section, { ...props }),
          ),
        )
      },
    }
  },
})
