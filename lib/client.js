/**
 * dsh-pending-matters —— 浏览器侧入口（第二步：侧栏入口 + 分组清单 + 详情抽屉）。
 *
 * 只做两件事：
 *   1. 在侧栏注册「待办」图标（sidebar.panellist）；它的 id 与主面板 main 的 key 相同，
 *      宿主按钮负责切换，点开即渲染我们的主面板；
 *   2. 主面板按紧迫度渲染固定五桶：逾期 → 今天 → 未来 7 天 → 未排期 → 已完成。
 *      行内只显示标题、相对截止时间、优先级标记；描述与标签收进点击后的详情抽屉。
 *
 * 数据全部来自宿主侧只读接口 GET /api/dsh-pending-matters/list，浏览器侧不直接碰磁盘。
 */
window.__ModuleLoader__.load({
  id: 'dsh-pending-matters',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useCallback, useEffect, useMemo, useRef, useState } = React

    const PANEL_KEY = 'pending-matters'
    const API_BASE = '/api/dsh-pending-matters'
    const REFRESH_INTERVAL_MS = 15000

    /** 固定五桶；逾期置顶。empty 是该桶为空时的占位文案。 */
    const BUCKETS = [
      { key: 'overdue', label: '逾期', empty: '没有逾期的事' },
      { key: 'today', label: '今天', empty: '今天没有到期的' },
      { key: 'upcoming', label: '未来 7 天', empty: '未来 7 天没有安排' },
      { key: 'unscheduled', label: '未排期', empty: '没有未排期的' },
      { key: 'done', label: '已完成', empty: '还没有完成的' },
    ]

    const PRIORITY_LABEL = { 1: '高', 2: '中', 3: '低' }

    /* ------------------------------ 纯函数工具 ------------------------------ */

    function pad2(value) {
      return value < 10 ? '0' + value : String(value)
    }

    /** 计算 from → to 相差的整天数；用 UTC 做日期算术，避开夏令时。 */
    function daysBetween(fromYmd, toYmd) {
      const from = String(fromYmd).split('-').map(Number)
      const to = String(toYmd).split('-').map(Number)
      if (from.length !== 3 || to.length !== 3 || from.concat(to).some(Number.isNaN)) return null
      return Math.round((Date.UTC(to[0], to[1] - 1, to[2]) - Date.UTC(from[0], from[1] - 1, from[2])) / 86400000)
    }

    /** 截止时间的相对表述：相对「今天」这个日期，而不是相对此刻。 */
    function relativeDue(due, today) {
      if (!due) return '未排期'
      const diff = daysBetween(today, due)
      if (diff === null) return String(due)
      if (diff === 0) return '今天'
      if (diff === 1) return '明天'
      if (diff > 1) return `${diff} 天后`
      if (diff === -1) return '逾期 1 天'
      return `逾期 ${-diff} 天`
    }

    function statusText(item) {
      if (item.status !== 'done') return '待办'
      return item.review && item.review.state === 'confirmed' ? '已完成' : '待确认'
    }

    function priorityText(priority) {
      if (!priority) return '未设置'
      return `!${priority}（${PRIORITY_LABEL[priority] || '—'}）`
    }

    function formatClock(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      return `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`
    }

    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    /** 与同仓插件一致：相对路径按 document.baseURI 解析，兼容子路径部署。 */
    function apiUrl(path) {
      try {
        return new URL(String(path).replace(/^\//, ''), document.baseURI).href
      } catch {
        return path
      }
    }

    async function fetchTodos(signal) {
      const response = await fetch(apiUrl(`${API_BASE}/list`), {
        method: 'GET',
        signal,
        credentials: 'same-origin',
        headers: { accept: 'application/json' },
      })
      let payload = null
      try { payload = await response.json() } catch { /* 非 JSON 响应统一走下面的错误分支 */ }
      if (!response.ok || !payload || payload.ok !== true) {
        const detail = payload && typeof payload.error === 'string' ? payload.error : `请求失败（HTTP ${response.status}）`
        throw new Error(detail)
      }
      return payload
    }

    /* --------------------------------- 样式 --------------------------------- */

    const PANEL_CSS = `
.pm-root { height: 100%; min-height: 0; display: flex; flex-direction: column; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font-size: 14px; line-height: 1.5; }
.pm-root * { box-sizing: border-box; }
.pm-header { flex: none; display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; width: 100%; max-width: 1240px; margin: 0 auto; padding: 26px 32px 14px; }
.pm-heading { display: flex; align-items: baseline; gap: 12px; min-width: 0; }
.pm-title { margin: 0; font-size: 22px; font-weight: 600; letter-spacing: .01em; }
.pm-subtitle { color: var(--dsw-alias-label-secondary); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pm-refresh { flex: none; appearance: none; border: 1px solid var(--dsw-alias-border-l1); background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 8px; padding: 5px 12px; font: inherit; font-size: 12px; cursor: pointer; transition: background-color .12s ease, color .12s ease; }
.pm-refresh:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); }
.pm-refresh:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.pm-refresh:disabled { opacity: .55; cursor: default; }
.pm-banner { flex: none; width: calc(100% - 64px); max-width: 860px; margin: 0 auto 12px; padding: 9px 14px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 13px; }
.pm-state { flex: 1; display: flex; align-items: center; justify-content: center; padding: 48px 24px; color: var(--dsw-alias-label-secondary); font-size: 13px; text-align: center; }
.pm-body { flex: 1; min-height: 0; display: flex; align-items: stretch; justify-content: center; gap: 24px; width: 100%; max-width: 1240px; margin: 0 auto; padding: 0 32px 40px; }
.pm-list { flex: 1 1 auto; min-width: 0; max-width: 860px; overflow-y: auto; padding: 2px 2px 24px; }
.pm-bucket { padding: 14px 0 6px; border-top: 1px solid var(--dsw-alias-border-l1); }
.pm-bucket:first-child { border-top: 0; padding-top: 0; }
.pm-bucket-head { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; padding: 0 10px; }
.pm-bucket-title { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: .02em; color: var(--dsw-alias-label-secondary); }
.pm-bucket-count { font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
/* 逾期是全页唯一使用高饱和色的区域：只在真有逾期条目时点亮。 */
.pm-bucket--overdue.has-items .pm-bucket-title,
.pm-bucket--overdue.has-items .pm-bucket-count { color: var(--dsw-alias-state-error-primary); }
.pm-bucket--overdue.has-items .pm-bucket-count { font-weight: 700; }
.pm-items { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 1px; }
.pm-row { appearance: none; -webkit-appearance: none; display: grid; grid-template-columns: minmax(0, 1fr) auto 22px; align-items: center; column-gap: 16px; width: 100%; padding: 9px 10px; border: 0; border-radius: 8px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; transition: background-color .12s ease; }
.pm-row:hover { background: var(--dsw-alias-bg-layer-1); }
.pm-row:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.pm-row.is-selected { background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2); }
.pm-row-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; color: var(--dsw-alias-label-primary); }
.pm-bucket--done .pm-row-title { color: var(--dsw-alias-label-secondary); }
.pm-row-due { font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.pm-row-priority { text-align: right; font-size: 12px; font-weight: 600; letter-spacing: .02em; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.pm-empty { margin: 0; padding: 3px 10px 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); opacity: .7; }
.pm-drawer { flex: none; width: min(380px, 42%); min-width: 260px; max-height: 100%; overflow-y: auto; padding: 20px 20px 28px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); animation: pm-drawer-in .18s ease-out; }
@keyframes pm-drawer-in { from { opacity: 0; transform: translateX(14px); } to { opacity: 1; transform: translateX(0); } }
.pm-drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
.pm-kicker { font-size: 12px; letter-spacing: .03em; color: var(--dsw-alias-label-secondary); }
.pm-close { appearance: none; border: 0; width: 28px; height: 28px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; background: transparent; color: var(--dsw-alias-label-secondary); font-size: 18px; line-height: 1; cursor: pointer; }
.pm-close:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.pm-close:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.pm-drawer-title { margin: 0 0 14px; font-size: 16px; font-weight: 600; line-height: 1.45; word-break: break-word; }
.pm-fields { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 14px; margin: 0 0 16px; padding: 12px 0; border-top: 1px solid var(--dsw-alias-border-l1); border-bottom: 1px solid var(--dsw-alias-border-l1); font-size: 13px; }
.pm-fields dt { color: var(--dsw-alias-label-secondary); }
.pm-fields dd { margin: 0; color: var(--dsw-alias-label-primary); word-break: break-word; }
.pm-section { margin-top: 14px; }
.pm-section-title { margin: 0 0 6px; font-size: 12px; font-weight: 600; letter-spacing: .02em; color: var(--dsw-alias-label-secondary); }
.pm-desc { margin: 0; font-size: 13px; line-height: 1.65; color: var(--dsw-alias-label-primary); white-space: pre-wrap; word-break: break-word; }
.pm-desc.is-empty { color: var(--dsw-alias-label-secondary); }
.pm-tags { display: flex; flex-wrap: wrap; gap: 6px; }
.pm-tag { padding: 1px 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 999px; font-size: 12px; color: var(--dsw-alias-label-secondary); }
@media (prefers-reduced-motion: reduce) { .pm-drawer { animation: none; } .pm-row, .pm-refresh { transition: none; } }
@media (max-width: 760px) { .pm-header { padding: 20px 16px 12px; } .pm-body { padding: 0 16px 28px; gap: 12px; } .pm-drawer { width: min(320px, 48%); min-width: 220px; padding: 16px; } }
`

    /* -------------------------------- 组件 -------------------------------- */

    /** 侧栏图标：原始绘制的待办清单字形，跟随主题 currentColor。 */
    function TodoIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: 'false', style: { display: 'block' },
      },
        h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 3 }),
        h('path', { d: 'M7.4 9.5l1 1 2-2.1' }),
        h('path', { d: 'M13.4 9.4h3.6' }),
        h('path', { d: 'M7.4 14.5l1 1 2-2.1' }),
        h('path', { d: 'M13.4 14.4h3.6' })
      )
    }

    function BucketSection({ bucket, items, today, selectedId, onSelect }) {
      const overdue = bucket.key === 'overdue'
      const className = 'pm-bucket pm-bucket--' + bucket.key + (overdue && items.length > 0 ? ' has-items' : '')
      return h('section', { className, 'aria-labelledby': 'pm-title-' + bucket.key },
        h('div', { className: 'pm-bucket-head' },
          h('h2', { className: 'pm-bucket-title', id: 'pm-title-' + bucket.key }, bucket.label),
          h('span', { className: 'pm-bucket-count', 'aria-label': `共 ${items.length} 条` }, String(items.length))
        ),
        items.length === 0
          ? h('p', { className: 'pm-empty' }, bucket.empty)
          : h('ul', { className: 'pm-items' },
              items.map((item) => h('li', { key: item.id },
                h('button', {
                  type: 'button',
                  className: 'pm-row' + (item.id === selectedId ? ' is-selected' : ''),
                  'aria-pressed': item.id === selectedId,
                  onClick: () => onSelect(item.id),
                },
                  h('span', { className: 'pm-row-title' }, item.title),
                  h('span', { className: 'pm-row-due' }, relativeDue(item.due, today)),
                  h('span', {
                    className: 'pm-row-priority',
                    title: item.priority ? `优先级 ${item.priority}` : undefined,
                  }, item.priority ? `!${item.priority}` : '')
                )
              ))
            )
      )
    }

    function TodoDrawer({ item, today, onClose }) {
      const due = item.due ? `${item.due}（${relativeDue(item.due, today)}）` : '未排期'
      const tags = Array.isArray(item.tags) ? item.tags : []
      return h('aside', { className: 'pm-drawer', role: 'dialog', 'aria-label': `待办详情：${item.title}` },
        h('div', { className: 'pm-drawer-head' },
          h('span', { className: 'pm-kicker' }, '待办详情'),
          h('button', { type: 'button', className: 'pm-close', 'aria-label': '关闭详情', onClick: onClose }, '×')
        ),
        h('h2', { className: 'pm-drawer-title' }, item.title),
        h('dl', { className: 'pm-fields' },
          h('dt', null, '状态'), h('dd', null, statusText(item)),
          h('dt', null, '截止'), h('dd', null, due),
          h('dt', null, '优先级'), h('dd', null, priorityText(item.priority))
        ),
        h('section', { className: 'pm-section' },
          h('h3', { className: 'pm-section-title' }, '描述'),
          h('p', { className: 'pm-desc' + (item.description ? '' : ' is-empty') }, item.description || '无描述')
        ),
        h('section', { className: 'pm-section' },
          h('h3', { className: 'pm-section-title' }, '标签'),
          tags.length > 0
            ? h('div', { className: 'pm-tags' }, tags.map((tag) => h('span', { key: tag, className: 'pm-tag' }, tag)))
            : h('p', { className: 'pm-desc is-empty' }, '无标签')
        )
      )
    }

    function TodoPanel() {
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [selectedId, setSelectedId] = useState(null)
      const abortRef = useRef(null)
      const mountedRef = useRef(true)

      const reload = useCallback(async (showSpinner) => {
        // 同一时刻只保留最后一次请求，避免慢响应覆盖新结果
        abortRef.current?.abort()
        const controller = new AbortController()
        abortRef.current = controller
        if (showSpinner) setLoading(true)
        try {
          const next = await fetchTodos(controller.signal)
          if (!mountedRef.current || controller.signal.aborted) return
          setData(next)
          setError(null)
        } catch (err) {
          if (!mountedRef.current || controller.signal.aborted) return
          setError(messageOf(err))
        } finally {
          if (mountedRef.current && !controller.signal.aborted) setLoading(false)
        }
      }, [])

      useEffect(() => {
        mountedRef.current = true
        reload(true)
        // 面板打开期间定时刷新：Agent 标了完成 / 退回清单后能自动看到变化
        const timer = window.setInterval(() => {
          if (document.visibilityState === 'visible') reload(false)
        }, REFRESH_INTERVAL_MS)
        const onFocus = () => reload(false)
        window.addEventListener('focus', onFocus)
        return () => {
          mountedRef.current = false
          window.clearInterval(timer)
          window.removeEventListener('focus', onFocus)
          abortRef.current?.abort()
        }
      }, [reload])

      useEffect(() => {
        if (!selectedId) return undefined
        const onKeyDown = (event) => { if (event.key === 'Escape') setSelectedId(null) }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [selectedId])

      const buckets = data ? data.buckets : null
      const items = useMemo(() => {
        if (!buckets) return []
        return BUCKETS.flatMap((bucket) => (buckets[bucket.key] && buckets[bucket.key].items) || [])
      }, [buckets])
      const selected = selectedId ? items.find((item) => item.id === selectedId) || null : null

      let activeCount = 0
      if (buckets) {
        for (const bucket of BUCKETS) {
          if (bucket.key !== 'done') activeCount += (buckets[bucket.key] && buckets[bucket.key].count) || 0
        }
      }
      const updatedAt = data ? formatClock(data.generatedAt) : ''
      const subtitle = data
        ? (activeCount > 0 ? `还有 ${activeCount} 件事` : '没有待办') + (updatedAt ? ` · 更新于 ${updatedAt}` : '')
        : ''

      return h('div', { className: 'pm-root' },
        h('style', null, PANEL_CSS),
        h('header', { className: 'pm-header' },
          h('div', { className: 'pm-heading' },
            h('h1', { className: 'pm-title' }, '待办'),
            subtitle ? h('span', { className: 'pm-subtitle' }, subtitle) : null
          ),
          h('button', {
            type: 'button',
            className: 'pm-refresh',
            disabled: loading,
            onClick: () => { reload(true) },
          }, loading ? '刷新中…' : '刷新')
        ),
        error && data ? h('div', { className: 'pm-banner', role: 'alert' }, `刷新失败：${error}`) : null,
        !data
          ? h('div', { className: 'pm-state', role: error ? 'alert' : 'status' },
              error ? `加载失败：${error}` : '正在加载待办…')
          : h('div', { className: 'pm-body' },
              h('div', { className: 'pm-list' },
                BUCKETS.map((bucket) => {
                  const group = (buckets && buckets[bucket.key]) || { count: 0, items: [] }
                  return h(BucketSection, {
                    key: bucket.key,
                    bucket,
                    items: group.items,
                    today: data.today,
                    selectedId,
                    onSelect: setSelectedId,
                  })
                })
              ),
              selected
                ? h(TodoDrawer, { key: selected.id, item: selected, today: data.today, onClose: () => setSelectedId(null) })
                : null
            )
      )
    }

    /* ------------------------------ 插件入口 ------------------------------ */

    function apply(ctx) {
      // 先挂主面板再挂侧栏入口：侧栏按钮被点击时必须已经有对应的 main 面板
      ctx.effect(() => ctx.slots.inject('main', () =>
        ctx.slots.register({ name: 'main', key: PANEL_KEY }, TodoPanel)
      ), 'dsh-pending-matters: main panel')

      ctx.effect(() => ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register({
          name: 'sidebar.panellist',
          id: PANEL_KEY,
          order: 30,
          label: () => '待办',
        }, TodoIcon)
      ), 'dsh-pending-matters: sidebar entry')
    }

    return { inject: ['slots'], apply }
  },
})
