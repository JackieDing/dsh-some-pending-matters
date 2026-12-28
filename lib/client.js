/**
 * dsh-pending-matters —— 浏览器侧入口（0.2.0）。
 *
 * 1. 侧栏「待办」入口（sidebar.panellist）与主面板（main）；
 * 2. 主面板按固定五桶做成页签：逾期 → 今天 → 未来 7 天 → 未排期 → 已完成（页签带计数、吸顶）；行内只显示
 *    标题 / 相对截止 / 优先级（待确认条目额外带一个低饱和徽标）；
 * 3. 面板内直接新增、删除；待确认条目在抽屉里「确认完成 / 退回清单」；
 * 4. 侧栏入口可直接拖动排序：改写 slot 条目的 order 并触发侧栏重排，
 *    顺序保存在 $DSH_HOME/pending-matters-sidebar-order.json。
 *
 * 数据全部通过宿主侧 HTTP 接口读写（/api/dsh-pending-matters/*），浏览器侧不直接碰磁盘。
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
    /** apply(ctx) 时记下的客户端上下文，供「开始任务」调用 uiWorkspace / conversation 服务。 */
    let hostContext = null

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

    /** 在 YYYY-MM-DD 上平移整天数，返回 YYYY-MM-DD。 */
    function shiftYmd(ymd, days) {
      const parts = String(ymd).split('-').map(Number)
      if (parts.length !== 3 || parts.some(Number.isNaN)) return ymd
      const date = new Date(parts[0], parts[1] - 1, parts[2] + days)
      return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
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

    function isPendingReview(item) {
      return item.status === 'done' && !!item.review && item.review.state === 'pending'
    }

    /** 与宿主分桶规则一致：算一条待办落入哪个桶（新建/编辑后自动切到对应页签）。 */
    function bucketKeyOfTodo(item, today) {
      if (!item) return null
      if (item.status === 'done' && item.review && item.review.state === 'confirmed') return 'done'
      if (!item.due) return 'unscheduled'
      if (item.due < today) return 'overdue'
      if (item.due === today) return 'today'
      return 'upcoming'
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

    function parseTags(text) {
      const tags = String(text || '').split(/[,，]/).map((tag) => tag.trim()).filter(Boolean)
      return tags.length > 0 ? tags : undefined
    }

    /** 与同仓插件一致：相对路径按 document.baseURI 解析，兼容子路径部署。 */
    function apiUrl(path) {
      try {
        return new URL(String(path).replace(/^\//, ''), document.baseURI).href
      } catch {
        return path
      }
    }

    /**
     * 统一的宿主接口调用。写请求（带 body）附带 x-dsh-pending-matters 头，
     * 宿主侧用它挡掉跨站简单请求；同源 cookie 默认随 credentials 发送。
     */
    async function requestJson(path, options = {}) {
      const method = options.method || 'GET'
      const headers = { accept: 'application/json' }
      let body
      if (options.body !== undefined) {
        headers['content-type'] = 'application/json'
        headers['x-dsh-pending-matters'] = '1'
        body = JSON.stringify(options.body)
      }
      const response = await fetch(apiUrl(`${API_BASE}${path}`), {
        method,
        signal: options.signal,
        credentials: 'same-origin',
        headers,
        body,
      })
      let payload = null
      try { payload = await response.json() } catch { /* 非 JSON 响应统一走下面的错误分支 */ }
      if (!response.ok || !payload || payload.ok !== true) {
        const detail = payload && typeof payload.error === 'string' ? payload.error : `请求失败（HTTP ${response.status}）`
        throw new Error(detail)
      }
      return payload
    }

    function fetchTodos(signal) {
      return requestJson('/list', { signal })
    }

    function serviceOf(ctx, name) {
      if (!ctx) return undefined
      try { if (typeof ctx.get === 'function') return ctx.get(name) } catch { /* 尝试直接属性 */ }
      try { return ctx[name] } catch { return undefined }
    }

    /** 从描述里提取第一个 http(s) 链接；去掉常见的句末标点。 */
    function extractFirstUrl(text) {
      if (!text) return ''
      const matched = String(text).match(/https?:\/\/[^\s<>"'`]+/)
      if (!matched) return ''
      return matched[0].replace(/[),.;:!?，。；：！？、）】》」』]+$/u, '')
    }

    /** 打开一条待办时带进新会话的上下文模板（纯文本预填到输入框，不自动发送）。 */
    function buildTaskPrompt(todo, today) {
      const prd = (typeof todo.prdUrl === 'string' && todo.prdUrl.trim()) ? todo.prdUrl.trim() : extractFirstUrl(todo.description)
      const due = todo.due ? `${todo.due}（${relativeDue(todo.due, today)}）` : '未排期'
      const priority = todo.priority ? `!${todo.priority}（${PRIORITY_LABEL[todo.priority] || '—'}）` : '未设置'
      const tags = Array.isArray(todo.tags) && todo.tags.length > 0 ? todo.tags.join('、') : '无'
      return [
        '请帮我推进这条待办：',
        '',
        '【任务】' + (todo.title || ''),
        '',
        '【PRD / 参考链接】',
        prd || '（无）',
        '',
        '【描述】',
        (todo.description || '').trim() || '（无）',
        '',
        '【其他信息】',
        '截止：' + due,
        '优先级：' + priority,
        '标签：' + tags,
        '',
        '请先阅读以上上下文，梳理实施计划并开始执行。',
      ].join('\n')
    }

    /**
     * 在工作区里打开/新开一个会话，并把任务上下文预填进它的输入框。
     * 走 uiWorkspace.openWorkspace + conversation.input.requestDraftInitialization（DSH 客户端内部服务，
     * 与官方 startSession 的草稿初始化同一条路径），失败会抛出给调用方显示。
     */
    async function openTaskSession(workspaceId, prompt) {
      const ctx = hostContext
      if (!ctx) throw new Error('插件上下文不可用')
      const uiWorkspace = serviceOf(ctx, 'uiWorkspace')
      if (!uiWorkspace || typeof uiWorkspace.openWorkspace !== 'function') {
        throw new Error('当前 DSH 环境不支持打开工作区会话')
      }
      const sessions = serviceOf(ctx, 'sessions')
      const conversation = serviceOf(ctx, 'conversation')
      const input = conversation && conversation.input
      if (!sessions || typeof sessions.binding !== 'function' || !input || typeof input.requestDraftInitialization !== 'function') {
        throw new Error('当前 DSH 版本缺少新会话输入框接口，无法带入任务信息')
      }
      let draftFailure = null
      await uiWorkspace.openWorkspace(workspaceId, (sessionId) => {
        try {
          const binding = sessions.binding(sessionId)
          if (!binding) throw new Error('新会话尚未就绪，无法写入任务信息')
          const status = input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' })
          if (status === 'blocked') throw new Error('新会话输入框当前不可写入（可能正在生成回复）')
        } catch (error) {
          draftFailure = error instanceof Error ? error : new Error(String(error))
          throw draftFailure
        }
      })
      if (draftFailure) throw draftFailure
    }

    function localTodayYmd() {
      const d = new Date()
      return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
    }

    function workspaceLabel(workspace) {
      if (!workspace) return ''
      const title = typeof workspace.title === 'string' ? workspace.title.trim() : ''
      if (title) return title
      const path = typeof workspace.path === 'string' ? workspace.path : ''
      if (path) {
        const parts = path.split(/[\\/]+/).filter(Boolean)
        return parts[parts.length - 1] || path
      }
      return String(workspace.workspaceId || '')
    }

    /* --------------------------------- 样式 --------------------------------- */

    const PANEL_CSS = `
.pm-root { height: 100%; min-height: 0; display: flex; flex-direction: column; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-base); font-size: 14px; line-height: 1.5; }
.pm-root * { box-sizing: border-box; }
.pm-header { flex: none; display: flex; align-items: flex-end; justify-content: space-between; gap: 16px; width: 100%; max-width: 1240px; margin: 0 auto; padding: 26px 32px 14px; }
.pm-heading { display: flex; align-items: baseline; gap: 12px; min-width: 0; }
.pm-title { margin: 0; font-size: 22px; font-weight: 600; letter-spacing: .01em; }
.pm-subtitle { color: var(--dsw-alias-label-secondary); font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pm-actions { flex: none; display: flex; align-items: center; gap: 8px; }
.pm-btn { appearance: none; -webkit-appearance: none; display: inline-flex; align-items: center; justify-content: center; gap: 4px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 6px 12px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; line-height: 1.4; cursor: pointer; white-space: nowrap; transition: background-color .12s ease, opacity .12s ease; }
.pm-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.pm-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.pm-btn:disabled { opacity: .5; cursor: default; }
.pm-btn--small { padding: 5px 12px; }
.pm-btn--primary { background: var(--dsw-alias-label-primary); border-color: transparent; color: var(--dsw-alias-label-primary-inverted); font-weight: 500; }
.pm-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-label-primary-inverted); opacity: .88; }
.pm-btn--ghost { border-color: transparent; color: var(--dsw-alias-label-secondary); }
.pm-btn--ghost:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.pm-btn--danger { border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-state-error-primary); font-weight: 500; }
.pm-btn--danger:hover:not(:disabled) { background: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary-inverted); }
.pm-btn--danger-solid { background: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary-inverted); font-weight: 600; }
.pm-btn--danger-solid:hover:not(:disabled) { background: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary-inverted); opacity: .88; }
.pm-btn--tiny { padding: 3px 8px; font-size: 12px; }
.pm-delete-btn { width: 100%; }
.pm-banner { flex: none; width: calc(100% - 64px); max-width: 860px; margin: 0 auto 12px; padding: 9px 14px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); font-size: 13px; }
.pm-state { flex: 1; display: flex; align-items: center; justify-content: center; padding: 48px 24px; color: var(--dsw-alias-label-secondary); font-size: 13px; text-align: center; }
.pm-body { flex: 1; min-height: 0; display: flex; align-items: stretch; justify-content: center; gap: 24px; width: 100%; max-width: 1240px; margin: 0 auto; padding: 0 32px 40px; }
.pm-list { flex: 1 1 auto; min-width: 0; max-width: 860px; overflow-y: auto; padding: 2px 2px 24px; }
.pm-addform { display: flex; flex-direction: column; gap: 10px; margin: 2px 0 16px; padding: 14px 16px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); }
.pm-addform-title { font-size: 12px; font-weight: 600; letter-spacing: .02em; color: var(--dsw-alias-label-secondary); }
.pm-addform-row { display: flex; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
.pm-addform-title-input { width: 100%; font-size: 14px; }
.pm-input { min-width: 0; height: 32px; padding: 4px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.4; }
.pm-input::placeholder { color: var(--dsw-alias-label-secondary); opacity: .75; }
.pm-input:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 0; }
.pm-select { padding-right: 6px; }
.pm-textarea { width: 100%; height: auto; min-height: 64px; padding: 8px 10px; resize: vertical; line-height: 1.55; }
.pm-field { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.pm-field-label { font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.pm-field--block { display: flex; flex-direction: column; align-items: stretch; gap: 4px; }
.pm-quick-dates { display: inline-flex; gap: 6px; }
.pm-chip { appearance: none; -webkit-appearance: none; height: 32px; padding: 0 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 12px; cursor: pointer; }
.pm-chip:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.pm-chip.is-active { color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); }
.pm-chip:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.pm-addform-more { display: flex; flex-direction: column; gap: 10px; }
.pm-addform-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.pm-spacer { flex: 1 1 auto; }
.pm-inline-error { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-primary); padding: 6px 10px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2); word-break: break-word; }
.pm-tabs { position: sticky; top: 0; z-index: 3; display: flex; gap: 4px; padding: 4px; margin: 0 0 14px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); overflow-x: auto; scrollbar-width: none; }
.pm-tabs::-webkit-scrollbar { display: none; }
.pm-tab { appearance: none; -webkit-appearance: none; flex: 1 0 auto; display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 34px; padding: 6px 12px; border: 1px solid transparent; border-radius: 9px; background: transparent; color: var(--dsw-alias-label-secondary); font: inherit; font-size: 13px; font-weight: 600; line-height: 1.3; white-space: nowrap; cursor: pointer; transition: background-color .12s ease, color .12s ease, box-shadow .12s ease; }
.pm-tab:hover:not(.is-active) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); color: var(--dsw-alias-label-primary); }
.pm-tab:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.pm-tab.is-active { background: var(--dsw-alias-label-primary); color: var(--dsw-alias-label-primary-inverted); box-shadow: 0 1px 3px rgba(0, 0, 0, .28); }
.pm-tab-count { display: inline-flex; align-items: center; justify-content: center; min-width: 20px; height: 20px; padding: 0 6px; border-radius: 999px; font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; line-height: 1; color: inherit; background: color-mix(in srgb, var(--dsw-alias-label-primary) 10%, transparent); }
.pm-tab-count.is-zero { opacity: .55; }
.pm-tab.is-active .pm-tab-count { background: color-mix(in srgb, var(--dsw-alias-label-primary-inverted) 18%, transparent); }
/* 逾期有未处理条目时是页签栏里唯一的高饱和强调：未选中红字红计数，选中整块红底。 */
.pm-tab--overdue.has-items:not(.is-active) { color: var(--dsw-alias-state-error-primary); }
.pm-tab--overdue.has-items:not(.is-active) .pm-tab-count { background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 14%, transparent); }
.pm-tab--overdue.has-items.is-active { background: var(--dsw-alias-state-error-primary); color: var(--dsw-alias-label-primary-inverted); }
.pm-bucket { padding: 14px 0 6px; border-top: 1px solid var(--dsw-alias-border-l1); }
.pm-bucket--tab { padding-top: 2px; border-top: 0; }
.pm-tabpanel .pm-empty { padding: 30px 10px; text-align: center; font-size: 13px; opacity: .8; }
.pm-bucket:first-child { border-top: 0; padding-top: 0; }
.pm-bucket-head { display: flex; align-items: center; gap: 8px; margin: 0 0 6px; padding: 0 10px; }
.pm-bucket-title { margin: 0; font-size: 13px; font-weight: 600; letter-spacing: .02em; color: var(--dsw-alias-label-secondary); }
.pm-bucket-count { font-size: 12px; font-weight: 500; font-variant-numeric: tabular-nums; color: var(--dsw-alias-label-secondary); }
/* 逾期是全页唯一使用高饱和色的区域：只在真有逾期条目时点亮。 */
.pm-bucket--overdue.has-items .pm-bucket-title,
.pm-bucket--overdue.has-items .pm-bucket-count { color: var(--dsw-alias-state-error-primary); }
.pm-bucket--overdue.has-items .pm-bucket-count { font-weight: 700; }
.pm-items { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 1px; }
.pm-row { display: flex; align-items: center; gap: 4px; width: 100%; padding: 0 10px 0 8px; border-radius: 8px; transition: background-color .12s ease; }
.pm-row:hover { background: var(--dsw-alias-bg-layer-1); }
.pm-row.is-selected { background: var(--dsw-alias-bg-layer-1); box-shadow: inset 0 0 0 1px var(--dsw-alias-border-l2); }
.pm-check { appearance: none; -webkit-appearance: none; flex: none; width: 20px; height: 20px; padding: 0; margin: 0; border: 1.5px solid var(--dsw-alias-border-l2); border-radius: 6px; background: transparent; color: var(--dsw-alias-label-primary-inverted); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: background-color .12s ease, border-color .12s ease, color .12s ease, opacity .12s ease; }
.pm-check:hover { border-color: var(--dsw-alias-label-primary); }
.pm-check:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.pm-check.is-checked { background: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-label-primary); color: var(--dsw-alias-label-primary-inverted); }
.pm-check.is-pending { border-style: dashed; border-color: var(--dsw-alias-label-secondary); color: var(--dsw-alias-label-secondary); background: transparent; }
.pm-check.is-pending:hover { border-color: var(--dsw-alias-label-primary); color: var(--dsw-alias-label-primary); }
.pm-row-open { appearance: none; -webkit-appearance: none; flex: 1; min-width: 0; display: grid; grid-template-columns: minmax(0, 1fr) auto 22px; align-items: center; column-gap: 16px; padding: 9px 0; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; }
.pm-row-open:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.pm-row-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 14px; color: var(--dsw-alias-label-primary); }
.pm-row.is-done .pm-row-title { text-decoration: line-through; text-decoration-thickness: 1px; color: var(--dsw-alias-label-secondary); }
.pm-row.is-done .pm-row-meta, .pm-row.is-done .pm-row-priority { opacity: .62; }
.pm-row-meta { display: inline-flex; align-items: center; gap: 8px; }
.pm-badge-pending { display: inline-flex; align-items: center; height: 18px; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 999px; font-size: 11px; line-height: 1; color: var(--dsw-alias-label-primary); background: var(--dsw-alias-bg-layer-2); white-space: nowrap; }
.pm-row-due { font-size: 12px; color: var(--dsw-alias-label-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; }
.pm-row-priority { text-align: right; font-size: 12px; font-weight: 600; letter-spacing: .02em; color: var(--dsw-alias-label-secondary); font-variant-numeric: tabular-nums; }
.pm-empty { margin: 0; padding: 3px 10px 8px; font-size: 12px; color: var(--dsw-alias-label-secondary); opacity: .7; }
.pm-drawer { flex: none; width: min(380px, 42%); min-width: 260px; max-height: 100%; overflow-y: auto; padding: 20px 20px 28px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 12px; background: var(--dsw-alias-bg-layer-1); animation: pm-drawer-in .18s ease-out; }
@keyframes pm-drawer-in { from { opacity: 0; transform: translateX(14px); } to { opacity: 1; transform: translateX(0); } }
.pm-drawer-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 10px; }
.pm-drawer-head-actions { display: inline-flex; align-items: center; gap: 4px; }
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
.pm-drawer-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 18px; padding-top: 14px; border-top: 1px solid var(--dsw-alias-border-l1); }
.pm-drawer-danger { margin-top: 14px; display: flex; flex-direction: column; gap: 8px; }
.pm-confirm-delete { display: flex; flex-direction: column; gap: 8px; padding: 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); }
.pm-confirm-text { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-primary); }
.pm-confirm-actions { display: flex; justify-content: flex-end; gap: 8px; }
.pm-editform { display: flex; flex-direction: column; gap: 10px; }
.pm-editform-row { display: flex; align-items: flex-end; gap: 10px; flex-wrap: wrap; }
.pm-edit-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
.pm-start-btn { appearance: none; -webkit-appearance: none; flex: none; width: 26px; height: 26px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-secondary); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: background-color .12s ease, color .12s ease; }
.pm-start-btn:hover { background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); }
.pm-start-btn:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.pm-drawer-start { margin-top: 14px; }
.pm-start-drawer-btn { width: 100%; }
.pm-link { color: var(--dsw-alias-label-primary); text-decoration: underline; text-underline-offset: 2px; word-break: break-all; }
.pm-link:hover { opacity: .8; }
.pm-modal-backdrop { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 24px; background: rgba(0, 0, 0, .5); }
.pm-modal { width: min(480px, 100%); max-height: min(78vh, 620px); overflow-y: auto; display: flex; flex-direction: column; gap: 12px; padding: 18px 18px 14px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 14px; background: var(--dsw-alias-bg-layer-2); color: var(--dsw-alias-label-primary); box-shadow: 0 16px 48px rgba(0, 0, 0, .35); outline: none; }
.pm-modal-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.pm-modal-title { margin: 0; font-size: 16px; font-weight: 600; }
.pm-modal-subtitle { margin: 4px 0 0; font-size: 12px; color: var(--dsw-alias-label-secondary); word-break: break-word; }
.pm-modal-empty { margin: 4px 0; font-size: 13px; line-height: 1.6; color: var(--dsw-alias-label-secondary); }
.pm-ws-list { display: flex; flex-direction: column; gap: 4px; max-height: 320px; overflow-y: auto; }
.pm-ws-item { appearance: none; -webkit-appearance: none; display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 10px; border: 1px solid transparent; border-radius: 10px; background: transparent; color: inherit; font: inherit; text-align: left; cursor: pointer; transition: background-color .12s ease, border-color .12s ease; }
.pm-ws-item:hover:not(:disabled) { background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); border-color: var(--dsw-alias-border-l1); }
.pm-ws-item:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: -2px; }
.pm-ws-item:disabled { opacity: .55; cursor: default; }
.pm-ws-item.is-busy { opacity: 1; border-color: var(--dsw-alias-border-l2); background: color-mix(in srgb, var(--dsw-alias-label-primary) 8%, transparent); }
.pm-ws-glyph { flex: none; display: inline-flex; color: var(--dsw-alias-label-secondary); }
.pm-ws-text { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.pm-ws-title { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-ws-path { font-size: 11px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pm-ws-state { flex: none; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.pm-ws-item.is-busy .pm-ws-state { color: var(--dsw-alias-label-primary); font-weight: 500; }
.pm-modal-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-top: 4px; }
.pm-modal-hint { font-size: 11px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
@media (prefers-reduced-motion: reduce) { .pm-drawer { animation: none; } .pm-row, .pm-btn, .pm-check { transition: none; } }
@media (max-width: 760px) { .pm-header { padding: 20px 16px 12px; } .pm-body { padding: 0 16px 28px; gap: 12px; } .pm-drawer { width: min(320px, 48%); min-width: 220px; padding: 16px; } .pm-tabs { gap: 2px; padding: 3px; } .pm-tab { padding: 6px 8px; font-size: 12px; gap: 4px; } }
`

    /* -------------------------- 侧栏拖动排序控制器 -------------------------- */

    /**
     * 侧栏顺序：DSH 没有公开的排序 API，sidebar 只按各入口注册时的 options.order 升序渲染。
     * 这里在客户端读取 slot 条目对象，改写每个条目的 options.order，并触发一次
     * sidebar.panellist 的变更通知让侧栏重新同步；拖拽监听挂在这些行上（document 捕获阶段）。
     * 只用 DSH 当前版本的公开运行时对象（ctx.slots.entriesOfSlot / subscribe / register），
     * 若未来版本改了条目结构或侧栏 DOM，这段会静默不生效，不影响待办主功能。
     */
    const SIDEBAR_SORT_CSS = `
[data-pm-sortable="1"] { cursor: grab; }
[data-pm-sortable="1"]:active { cursor: grabbing; }
[data-pm-sortable="1"][data-pm-dragging="1"] { opacity: .45; }
[data-pm-sortable="1"][data-pm-drop="before"]::before,
[data-pm-sortable="1"][data-pm-drop="after"]::after { content: ''; position: absolute; left: 6px; right: 6px; height: 2px; border-radius: 1px; background: var(--dsw-alias-brand-primary); pointer-events: none; z-index: 5; }
[data-pm-sortable="1"][data-pm-drop="before"]::before { top: -2px; }
[data-pm-sortable="1"][data-pm-drop="after"]::after { bottom: -2px; }
/* 侧栏滚动时把全局面板入口（含「待办」）吸附在滚动区域顶部，始终可见。 */
nav[data-pm-sticky-nav="1"] { position: sticky; top: 0; z-index: 6; background: var(--dsw-specific-sidebar-fill, var(--dsw-alias-bg-base)); padding-bottom: 4px; backdrop-filter: blur(10px); }
`

    function createSidebarSorter(ctx) {
      if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return () => {}
      const slots = ctx.slots
      if (!slots || typeof slots.entriesOfSlot !== 'function' || typeof slots.register !== 'function' || typeof slots.subscribe !== 'function') {
        return () => {}
      }

      let savedOrder = []
      let effectiveOrder = []
      let dragId = null
      let dropRow = null
      let dropPlace = null
      let pokeQueued = false
      let frame = null
      let disposed = false
      let stickyNav = null
      const rowIds = new WeakMap()
      const originalOrders = new Map()

      function entries() {
        try { return Array.from(slots.entriesOfSlot('sidebar.panellist') || []) } catch { return [] }
      }
      function idOf(entry) { return entry && entry.options ? entry.options.id : undefined }
      function labelOf(entry) {
        try {
          const label = entry && entry.options ? entry.options.label : undefined
          return typeof label === 'function' ? label() : label
        } catch { return undefined }
      }

      /** 把保存的顺序套到当前 slot 条目上，返回是否有条目的 order 被改动。 */
      function applySavedOrder() {
        const list = entries()
        if (list.length === 0) return false
        const byId = new Map()
        for (const entry of list) {
          const id = idOf(entry)
          if (id !== undefined && !byId.has(id)) byId.set(id, entry)
        }
        const known = savedOrder.filter((id) => byId.has(id))
        const unknown = list
          .filter((entry) => { const id = idOf(entry); return id !== undefined && !known.includes(id) })
          .sort((a, b) => (a.options.order ?? 0) - (b.options.order ?? 0))
          .map((entry) => idOf(entry))
        effectiveOrder = known.concat(unknown)
        // 从未保存过顺序：完全保持宿主默认排序，不碰任何条目
        if (savedOrder.length === 0) return false
        let changed = false
        effectiveOrder.forEach((id, index) => {
          const entry = byId.get(id)
          if (!entry || entry.options.order === index * 10) return
          if (!originalOrders.has(entry)) originalOrders.set(entry, entry.options.order)
          entry.options.order = index * 10
          changed = true
        })
        return changed
      }

      /** 用一次瞬时的注册 + 注销触发 sidebar.panellist 变更通知，让侧栏重新按 order 同步。 */
      function poke() {
        if (pokeQueued) return
        pokeQueued = true
        queueMicrotask(() => {
          pokeQueued = false
          if (disposed) return
          try {
            const dispose = slots.register({ name: 'sidebar.panellist', id: '__pm_order_poke__', order: 999999 }, () => null)
            dispose()
          } catch { /* 侧栏还没声明时忽略，等下一次同步 */ }
        })
      }

      function sync() {
        if (disposed) return
        if (applySavedOrder()) poke()
        scheduleMark()
      }

      function findNav() {
        const icon = document.querySelector('svg[data-pm-icon="1"]')
        return icon && icon.closest ? icon.closest('nav') : null
      }

      /** 给侧栏 nav 里的每个入口行标上 draggable 与入口 id，确保拖拽事件能识别它们。 */
      function markRows() {
        frame = null
        if (disposed) return
        const nav = findNav()
        if (!nav) return
        if (nav !== stickyNav) {
          if (stickyNav) stickyNav.removeAttribute('data-pm-sticky-nav')
          stickyNav = nav
        }
        if (nav.getAttribute('data-pm-sticky-nav') !== '1') nav.setAttribute('data-pm-sticky-nav', '1')
        const labelToId = new Map()
        for (const entry of entries()) {
          const label = labelOf(entry)
          if (typeof label === 'string' && !labelToId.has(label)) labelToId.set(label, idOf(entry))
        }
        for (const row of Array.from(nav.children)) {
          if (!row || row.nodeType !== 1) continue
          const button = row.querySelector ? row.querySelector('button[aria-label]') : null
          const isMenu = !button || button.getAttribute('aria-haspopup') === 'menu'
          if (isMenu) {
            // 「更多」菜单入口不参与排序，确保不会被误标
            if (row.hasAttribute('data-pm-sortable')) {
              row.removeAttribute('data-pm-sortable')
              row.removeAttribute('draggable')
            }
            rowIds.delete(row)
            continue
          }
          const id = labelToId.get(button.getAttribute('aria-label'))
          if (!id) continue
          rowIds.set(row, id)
          if (row.getAttribute('data-pm-sortable') !== '1') row.setAttribute('data-pm-sortable', '1')
          if (row.getAttribute('draggable') !== 'true') row.setAttribute('draggable', 'true')
        }
      }

      function scheduleMark() {
        if (frame !== null || disposed) return
        frame = window.requestAnimationFrame(markRows)
      }

      function closestSortable(node) {
        return node && node.closest ? node.closest('[data-pm-sortable="1"]') : null
      }

      function clearDrop() {
        if (dropRow) dropRow.removeAttribute('data-pm-drop')
        dropRow = null
        dropPlace = null
      }

      function onDragStart(event) {
        const row = closestSortable(event.target)
        if (!row) return
        const id = rowIds.get(row)
        if (!id) { event.preventDefault(); return }
        dragId = id
        try {
          event.dataTransfer.effectAllowed = 'move'
          event.dataTransfer.setData('text/plain', id)
        } catch { /* 某些环境没有 dataTransfer，不影响排序 */ }
        row.setAttribute('data-pm-dragging', '1')
      }

      function onDragOver(event) {
        if (!dragId) return
        const row = closestSortable(event.target)
        if (!row) return
        const id = rowIds.get(row)
        if (!id) return
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        if (id === dragId) { clearDrop(); return }
        const rect = row.getBoundingClientRect()
        const place = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
        if (dropRow === row && dropPlace === place) return
        clearDrop()
        dropRow = row
        dropPlace = place
        row.setAttribute('data-pm-drop', place)
      }

      function finishDrag() {
        if (dragId) {
          const dragged = document.querySelector('[data-pm-sortable="1"][data-pm-dragging="1"]')
          if (dragged) dragged.removeAttribute('data-pm-dragging')
        }
        clearDrop()
        dragId = null
      }

      function commitOrder(order) {
        savedOrder = order.slice()
        effectiveOrder = order.slice()
        if (applySavedOrder()) poke()
        scheduleMark()
        requestJson('/sidebar-order/save', { method: 'POST', body: { order: savedOrder } }).catch((err) => {
          console.warn('[dsh-pending-matters] 侧栏顺序保存失败：', messageOf(err))
        })
      }

      function onDrop(event) {
        if (!dragId) return
        const row = closestSortable(event.target)
        if (!row) return
        event.preventDefault()
        const targetId = rowIds.get(row)
        let place = dropPlace
        if (place !== 'before' && place !== 'after') {
          const rect = row.getBoundingClientRect()
          place = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'
        }
        const fromId = dragId
        finishDrag()
        if (!targetId || targetId === fromId) return
        const order = effectiveOrder.slice()
        const fromIndex = order.indexOf(fromId)
        if (fromIndex < 0) return
        order.splice(fromIndex, 1)
        let insertAt = order.indexOf(targetId)
        if (insertAt < 0) return
        if (place === 'after') insertAt += 1
        order.splice(insertAt, 0, fromId)
        if (order.join('\n') === effectiveOrder.join('\n')) return
        commitOrder(order)
      }

      function onDragEnd() { finishDrag() }

      const styleEl = document.createElement('style')
      styleEl.setAttribute('data-pm-sort-style', '1')
      styleEl.textContent = SIDEBAR_SORT_CSS
      document.head.appendChild(styleEl)

      const observer = new MutationObserver(scheduleMark)
      observer.observe(document.body, { childList: true, subtree: true })

      document.addEventListener('dragstart', onDragStart, true)
      document.addEventListener('dragover', onDragOver, true)
      document.addEventListener('drop', onDrop, true)
      document.addEventListener('dragend', onDragEnd, true)

      let unsubscribe = null
      try {
        unsubscribe = slots.subscribe('sidebar.panellist', () => { sync() })
      } catch { /* 忽略订阅失败，拖动仍会在拖动结束时应用 */ }

      // 启动时拉取已保存顺序，并处理之后才注册的入口（新插件默认排在末尾）
      requestJson('/sidebar-order').then((payload) => {
        if (disposed) return
        savedOrder = Array.isArray(payload.order) ? payload.order.slice() : []
        sync()
      }).catch(() => { /* 宿主接口不可用时保持默认顺序 */ })

      return () => {
        disposed = true
        try { if (unsubscribe) unsubscribe() } catch { /* ignore */ }
        try { observer.disconnect() } catch { /* ignore */ }
        if (frame !== null) window.cancelAnimationFrame(frame)
        document.removeEventListener('dragstart', onDragStart, true)
        document.removeEventListener('dragover', onDragOver, true)
        document.removeEventListener('drop', onDrop, true)
        document.removeEventListener('dragend', onDragEnd, true)
        try { styleEl.remove() } catch { /* ignore */ }
        for (const row of Array.from(document.querySelectorAll('[data-pm-sortable]'))) {
          row.removeAttribute('data-pm-sortable')
          row.removeAttribute('draggable')
          row.removeAttribute('data-pm-drop')
          row.removeAttribute('data-pm-dragging')
        }
        if (stickyNav) stickyNav.removeAttribute('data-pm-sticky-nav')
        for (const nav of Array.from(document.querySelectorAll('[data-pm-sticky-nav]'))) nav.removeAttribute('data-pm-sticky-nav')
        for (const [entry, order] of originalOrders) entry.options.order = order
      }
    }

    /* -------------------------------- 组件 -------------------------------- */

    /** 侧栏图标：原始绘制的待办清单字形，跟随主题 currentColor。 */
    function TodoIcon({ size = 16 }) {
      return h('svg', {
        width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: 'false', 'data-pm-icon': '1', style: { display: 'block' },
      },
        h('rect', { x: 3.5, y: 4.5, width: 17, height: 15, rx: 3 }),
        h('path', { d: 'M7.4 9.5l1 1 2-2.1' }),
        h('path', { d: 'M13.4 9.4h3.6' }),
        h('path', { d: 'M7.4 14.5l1 1 2-2.1' }),
        h('path', { d: 'M13.4 14.4h3.6' })
      )
    }

    /** 行内的方形勾选框：未完成空心、待确认虚线框+淡勾、已确认实心+勾。 */
    function CheckGlyph() {
      return h('svg', {
        width: 13, height: 13, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
        strokeWidth: 2.2, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true, focusable: 'false',
      }, h('path', { d: 'M3.2 8.4l3 3 6.6-6.8' }))
    }

    function BucketSection({ bucket, items, today, selectedId, onSelect, onToggle, onStart, showHead = true }) {
      const overdue = bucket.key === 'overdue'
      const className = 'pm-bucket pm-bucket--' + bucket.key + (overdue && items.length > 0 ? ' has-items' : '') + (showHead ? '' : ' pm-bucket--tab')
      return h('section', { className, 'aria-labelledby': showHead ? 'pm-title-' + bucket.key : undefined },
        showHead
          ? h('div', { className: 'pm-bucket-head' },
              h('h2', { className: 'pm-bucket-title', id: 'pm-title-' + bucket.key }, bucket.label),
              h('span', { className: 'pm-bucket-count', 'aria-label': `共 ${items.length} 条` }, String(items.length))
            )
          : null,
        items.length === 0
          ? h('p', { className: 'pm-empty' }, bucket.empty)
          : h('ul', { className: 'pm-items' },
              items.map((item) => {
                const pending = isPendingReview(item)
                const done = item.status === 'done' && !!item.review && item.review.state === 'confirmed'
                const rowClass = 'pm-row' + (item.id === selectedId ? ' is-selected' : '') + (done ? ' is-done' : '') + (pending ? ' is-pending' : '')
                const checkLabel = done ? `取消完成：${item.title}` : pending ? `确认完成：${item.title}` : `标记完成：${item.title}`
                return h('li', { key: item.id },
                  h('div', { className: rowClass },
                    h('button', {
                      type: 'button',
                      className: 'pm-check' + (done ? ' is-checked' : pending ? ' is-pending' : ''),
                      'aria-label': checkLabel,
                      'aria-pressed': done,
                      title: checkLabel,
                      onClick: () => onToggle(item),
                    }, (done || pending) ? h(CheckGlyph) : null),
                    h('button', {
                      type: 'button',
                      className: 'pm-row-open',
                      'aria-pressed': item.id === selectedId,
                      onClick: () => onSelect(item.id),
                    },
                      h('span', { className: 'pm-row-title' }, item.title),
                      h('span', { className: 'pm-row-meta' },
                        pending ? h('span', { className: 'pm-badge-pending' }, '待确认') : null,
                        h('span', { className: 'pm-row-due' }, relativeDue(item.due, today))
                      ),
                      h('span', {
                        className: 'pm-row-priority',
                        title: item.priority ? `优先级 ${item.priority}` : undefined,
                      }, item.priority ? `!${item.priority}` : '')
                    ),
                    h('button', {
                      type: 'button',
                      className: 'pm-start-btn',
                      'aria-label': `开始任务：${item.title}`,
                      title: `开始任务：${item.title}`,
                      onClick: () => onStart(item),
                    },
                      h('svg', {
                        width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor',
                        strokeWidth: 1.6, strokeLinejoin: 'round', 'aria-hidden': true, focusable: 'false',
                      }, h('path', { d: 'M4.4 2.8v10.4L12.8 8z' }))
                    )
                  )
                )
              })
            )
      )
    }

    function TodoDrawer({ item, today, onClose, onConfirm, onReopen, onDelete, onUpdate, onStart, busyAction, actionError }) {
      const [confirmDelete, setConfirmDelete] = useState(false)
      const [editing, setEditing] = useState(false)
      const [draftTitle, setDraftTitle] = useState('')
      const [draftDue, setDraftDue] = useState('')
      const [draftPriority, setDraftPriority] = useState('')
      const [draftDescription, setDraftDescription] = useState('')
      const [draftTags, setDraftTags] = useState('')
      const [draftPrdUrl, setDraftPrdUrl] = useState('')
      const [saving, setSaving] = useState(false)
      const [editError, setEditError] = useState(null)

      const due = item.due ? `${item.due}（${relativeDue(item.due, today)}）` : '未排期'
      const tags = Array.isArray(item.tags) ? item.tags : []
      const pending = isPendingReview(item)
      const busy = busyAction !== null || saving
      const tomorrow = shiftYmd(today, 1)
      const prdLink = (typeof item.prdUrl === 'string' && item.prdUrl.trim()) ? item.prdUrl.trim() : extractFirstUrl(item.description)

      function startEdit() {
        setDraftTitle(item.title || '')
        setDraftDue(item.due || '')
        setDraftPriority(item.priority ? String(item.priority) : '')
        setDraftDescription(item.description || '')
        setDraftTags(tags.join(', '))
        setDraftPrdUrl(item.prdUrl || '')
        setEditError(null)
        setConfirmDelete(false)
        setEditing(true)
      }

      async function submitEdit(event) {
        if (event && event.preventDefault) event.preventDefault()
        if (busy) return
        const cleanTitle = draftTitle.trim()
        if (!cleanTitle) {
          setEditError('标题不能为空：先写要做什么。')
          return
        }
        setSaving(true)
        setEditError(null)
        try {
          await onUpdate(item, {
            title: cleanTitle,
            description: draftDescription.trim(),
            tags: parseTags(draftTags) || [],
            prdUrl: draftPrdUrl.trim() || null,
            due: draftDue || null,
            priority: draftPriority ? Number(draftPriority) : null,
          })
          setSaving(false)
          setEditing(false)
        } catch (err) {
          setEditError(messageOf(err))
          setSaving(false)
        }
      }

      if (editing) {
        return h('aside', { className: 'pm-drawer', role: 'dialog', 'aria-label': `编辑待办：${item.title}` },
          h('div', { className: 'pm-drawer-head' },
            h('span', { className: 'pm-kicker' }, '编辑待办'),
            h('button', { type: 'button', className: 'pm-close', 'aria-label': '关闭详情', onClick: onClose }, '×')
          ),
          h('form', {
            className: 'pm-editform',
            onSubmit: submitEdit,
            onKeyDown: (event) => {
              if (event.key === 'Escape') {
                event.stopPropagation()
                if (!saving) setEditing(false)
              }
            },
          },
            h('label', { className: 'pm-field pm-field--block' },
              h('span', { className: 'pm-field-label' }, '标题'),
              h('input', {
                className: 'pm-input', type: 'text', value: draftTitle, maxLength: 200, 'aria-label': '编辑标题',
                onChange: (event) => setDraftTitle(event.target.value),
              })
            ),
            h('div', { className: 'pm-editform-row' },
              h('label', { className: 'pm-field' },
                h('span', { className: 'pm-field-label' }, '截止'),
                h('input', {
                  className: 'pm-input', type: 'date', value: draftDue, 'aria-label': '编辑截止日期',
                  onChange: (event) => setDraftDue(event.target.value),
                })
              ),
              h('div', { className: 'pm-quick-dates' },
                h('button', {
                  type: 'button', className: 'pm-chip' + (draftDue === today ? ' is-active' : ''),
                  onClick: () => setDraftDue(draftDue === today ? '' : today),
                }, '今天'),
                h('button', {
                  type: 'button', className: 'pm-chip' + (draftDue === tomorrow ? ' is-active' : ''),
                  onClick: () => setDraftDue(draftDue === tomorrow ? '' : tomorrow),
                }, '明天'),
                h('button', {
                  type: 'button', className: 'pm-chip', disabled: !draftDue,
                  onClick: () => setDraftDue(''),
                }, '清除')
              )
            ),
            h('label', { className: 'pm-field' },
              h('span', { className: 'pm-field-label' }, '优先级'),
              h('select', {
                className: 'pm-input pm-select', value: draftPriority, 'aria-label': '编辑优先级',
                onChange: (event) => setDraftPriority(event.target.value),
              },
                h('option', { value: '' }, '无'),
                h('option', { value: '1' }, '!1 高'),
                h('option', { value: '2' }, '!2 中'),
                h('option', { value: '3' }, '!3 低')
              )
            ),
            h('label', { className: 'pm-field pm-field--block' },
              h('span', { className: 'pm-field-label' }, '描述'),
              h('textarea', {
                className: 'pm-input pm-textarea', rows: 4, value: draftDescription, maxLength: 2000,
                placeholder: '可留空', 'aria-label': '编辑描述',
                onChange: (event) => setDraftDescription(event.target.value),
              })
            ),
            h('label', { className: 'pm-field pm-field--block' },
              h('span', { className: 'pm-field-label' }, '标签'),
              h('input', {
                className: 'pm-input', type: 'text', value: draftTags, maxLength: 300,
                placeholder: '用逗号分隔，例如：财务, 月底前', 'aria-label': '编辑标签',
                onChange: (event) => setDraftTags(event.target.value),
              })
            ),
            h('label', { className: 'pm-field pm-field--block' },
              h('span', { className: 'pm-field-label' }, 'PRD 链接'),
              h('input', {
                className: 'pm-input', type: 'url', value: draftPrdUrl, maxLength: 2000,
                placeholder: 'https://…（可留空；留空时开始任务会尝试取描述里的链接）', 'aria-label': '编辑 PRD 链接',
                onChange: (event) => setDraftPrdUrl(event.target.value),
              })
            ),
            editError ? h('div', { className: 'pm-inline-error', role: 'alert' }, editError) : null,
            h('div', { className: 'pm-edit-actions' },
              h('button', {
                type: 'button', className: 'pm-btn pm-btn--ghost', disabled: saving,
                onClick: () => setEditing(false),
              }, '取消'),
              h('button', { type: 'submit', className: 'pm-btn pm-btn--primary', disabled: saving }, saving ? '保存中…' : '保存')
            )
          )
        )
      }

      return h('aside', { className: 'pm-drawer', role: 'dialog', 'aria-label': `待办详情：${item.title}` },
        h('div', { className: 'pm-drawer-head' },
          h('span', { className: 'pm-kicker' }, '待办详情'),
          h('div', { className: 'pm-drawer-head-actions' },
            h('button', {
              type: 'button', className: 'pm-btn pm-btn--ghost pm-btn--tiny pm-edit-btn', disabled: busy,
              onClick: startEdit,
            }, '编辑'),
            h('button', { type: 'button', className: 'pm-close', 'aria-label': '关闭详情', onClick: onClose }, '×')
          )
        ),
        h('h2', { className: 'pm-drawer-title' }, item.title),
        h('dl', { className: 'pm-fields' },
          h('dt', null, '状态'), h('dd', null, statusText(item)),
          h('dt', null, '截止'), h('dd', null, due),
          h('dt', null, '优先级'), h('dd', null, priorityText(item.priority)),
          h('dt', null, 'PRD 链接'), h('dd', null, prdLink
            ? h('a', { className: 'pm-link', href: prdLink, target: '_blank', rel: 'noopener noreferrer' }, prdLink)
            : '无')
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
        ),
        pending
          ? h('div', { className: 'pm-drawer-actions' },
              h('button', {
                type: 'button', className: 'pm-btn pm-btn--primary', disabled: busy,
                onClick: () => onConfirm(item),
              }, busyAction === 'confirm' ? '确认中…' : '确认完成'),
              h('button', {
                type: 'button', className: 'pm-btn', disabled: busy,
                onClick: () => onReopen(item),
              }, busyAction === 'reopen' ? '退回中…' : '退回清单')
            )
          : null,
        actionError ? h('div', { className: 'pm-inline-error', role: 'alert' }, actionError) : null,
        h('div', { className: 'pm-drawer-start' },
          h('button', {
            type: 'button', className: 'pm-btn pm-btn--primary pm-start-drawer-btn', disabled: busy,
            onClick: () => onStart(item),
          }, '▶ 开始任务')
        ),
        h('div', { className: 'pm-drawer-danger' },
          confirmDelete
            ? h('div', { className: 'pm-confirm-delete' },
                h('span', { className: 'pm-confirm-text' }, '删除后不可恢复，确定删除这条待办？'),
                h('div', { className: 'pm-confirm-actions' },
                  h('button', {
                    type: 'button', className: 'pm-btn pm-btn--ghost', disabled: busy,
                    onClick: () => setConfirmDelete(false),
                  }, '取消'),
                  h('button', {
                    type: 'button', className: 'pm-btn pm-btn--danger-solid', disabled: busy,
                    onClick: () => onDelete(item),
                  }, busyAction === 'delete' ? '删除中…' : '确认删除')
                )
              )
            : h('button', {
                type: 'button', className: 'pm-btn pm-btn--danger pm-delete-btn', disabled: busy,
                onClick: () => setConfirmDelete(true),
              }, '删除待办')
        )
      )
    }

    /** 面板内的新建表单：标题必填，日期 / 优先级 / 描述 / 标签可选。 */
    function AddForm({ today, onAdded, onCancel }) {
      const [title, setTitle] = useState('')
      const [due, setDue] = useState('')
      const [priority, setPriority] = useState('')
      const [description, setDescription] = useState('')
      const [tagsText, setTagsText] = useState('')
      const [prdUrl, setPrdUrl] = useState('')
      const [showMore, setShowMore] = useState(false)
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const titleRef = useRef(null)

      useEffect(() => {
        if (titleRef.current && typeof titleRef.current.focus === 'function') titleRef.current.focus()
      }, [])

      const tomorrow = shiftYmd(today, 1)

      async function submit(event) {
        if (event && event.preventDefault) event.preventDefault()
        if (busy) return
        const cleanTitle = title.trim()
        if (!cleanTitle) {
          setError('标题不能为空：先写要做什么。')
          if (titleRef.current && typeof titleRef.current.focus === 'function') titleRef.current.focus()
          return
        }
        setBusy(true)
        setError(null)
        try {
          const payload = await requestJson('/add', {
            method: 'POST',
            body: {
              title: cleanTitle,
              description: description.trim() || undefined,
              tags: parseTags(tagsText),
              prdUrl: prdUrl.trim() || undefined,
              due: due || undefined,
              priority: priority ? Number(priority) : undefined,
            },
          })
          onAdded(payload)
        } catch (err) {
          setError(messageOf(err))
          setBusy(false)
        }
      }

      return h('form', {
        className: 'pm-addform',
        onSubmit: submit,
        onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); onCancel() } },
      },
        h('div', { className: 'pm-addform-title' }, '新建待办'),
        h('div', { className: 'pm-addform-row' },
          h('input', {
            ref: titleRef, className: 'pm-input pm-addform-title-input', type: 'text', value: title,
            placeholder: '要做什么？', maxLength: 200, 'aria-label': '待办标题',
            onChange: (event) => setTitle(event.target.value),
          })
        ),
        h('div', { className: 'pm-addform-row' },
          h('label', { className: 'pm-field' },
            h('span', { className: 'pm-field-label' }, '截止'),
            h('input', {
              className: 'pm-input', type: 'date', value: due, 'aria-label': '截止日期',
              onChange: (event) => setDue(event.target.value),
            })
          ),
          h('div', { className: 'pm-quick-dates' },
            h('button', {
              type: 'button', className: 'pm-chip' + (due === today ? ' is-active' : ''),
              onClick: () => setDue(due === today ? '' : today),
            }, '今天'),
            h('button', {
              type: 'button', className: 'pm-chip' + (due === tomorrow ? ' is-active' : ''),
              onClick: () => setDue(due === tomorrow ? '' : tomorrow),
            }, '明天')
          ),
          h('label', { className: 'pm-field' },
            h('span', { className: 'pm-field-label' }, '优先级'),
            h('select', {
              className: 'pm-input pm-select', value: priority, 'aria-label': '优先级',
              onChange: (event) => setPriority(event.target.value),
            },
              h('option', { value: '' }, '无'),
              h('option', { value: '1' }, '!1 高'),
              h('option', { value: '2' }, '!2 中'),
              h('option', { value: '3' }, '!3 低')
            )
          )
        ),
        showMore
          ? h('div', { className: 'pm-addform-more' },
              h('label', { className: 'pm-field pm-field--block' },
                h('span', { className: 'pm-field-label' }, '描述'),
                h('textarea', {
                  className: 'pm-input pm-textarea', rows: 3, value: description, maxLength: 2000,
                  placeholder: '补充细节，可留空', 'aria-label': '描述',
                  onChange: (event) => setDescription(event.target.value),
                })
              ),
              h('label', { className: 'pm-field pm-field--block' },
                h('span', { className: 'pm-field-label' }, '标签'),
                h('input', {
                  className: 'pm-input', type: 'text', value: tagsText, maxLength: 300,
                  placeholder: '用逗号分隔，例如：财务, 月底前', 'aria-label': '标签',
                  onChange: (event) => setTagsText(event.target.value),
                })
              ),
              h('label', { className: 'pm-field pm-field--block' },
                h('span', { className: 'pm-field-label' }, 'PRD 链接'),
                h('input', {
                  className: 'pm-input', type: 'url', value: prdUrl, maxLength: 2000,
                  placeholder: 'https://…（可选）', 'aria-label': 'PRD 链接',
                  onChange: (event) => setPrdUrl(event.target.value),
                })
              )
            )
          : null,
        error ? h('div', { className: 'pm-inline-error', role: 'alert' }, error) : null,
        h('div', { className: 'pm-addform-actions' },
          h('button', {
            type: 'button', className: 'pm-btn pm-btn--ghost',
            onClick: () => setShowMore((value) => !value),
          }, showMore ? '收起描述与标签' : '+ 描述与标签'),
          h('span', { className: 'pm-spacer' }),
          h('button', { type: 'button', className: 'pm-btn pm-btn--ghost', onClick: onCancel, disabled: busy }, '取消'),
          h('button', { type: 'submit', className: 'pm-btn pm-btn--primary', disabled: busy }, busy ? '添加中…' : '添加')
        )
      )
    }

    /** 「开始任务」的工作区选择对话框：列出所有工作区，选中后在对应工作区打开新会话。 */
    function WorkspacePicker({ todo, snapshot, busyId, error, onPick, onClose }) {
      const dialogRef = useRef(null)
      const workspaces = snapshot && Array.isArray(snapshot.items) ? snapshot.items : []
      const busy = busyId !== null && busyId !== undefined

      useEffect(() => {
        if (dialogRef.current && typeof dialogRef.current.focus === 'function') dialogRef.current.focus()
      }, [])

      useEffect(() => {
        const onKeyDown = (event) => { if (event.key === 'Escape' && !busy) onClose() }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [busy, onClose])

      return h('div', {
        className: 'pm-modal-backdrop',
        onClick: (event) => { if (event.target === event.currentTarget && !busy) onClose() },
      },
        h('div', {
          className: 'pm-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择工作区开始任务',
          tabIndex: -1, ref: dialogRef,
        },
          h('div', { className: 'pm-modal-head' },
            h('div', null,
              h('h2', { className: 'pm-modal-title' }, '选择工作区开始任务'),
              h('p', { className: 'pm-modal-subtitle' }, `「${todo.title}」的标题、描述、PRD 链接等信息会带入新会话输入框`)
            ),
            h('button', {
              type: 'button', className: 'pm-close', 'aria-label': '关闭', disabled: busy, onClick: onClose,
            }, '×')
          ),
          error ? h('div', { className: 'pm-inline-error', role: 'alert' }, `开始任务失败：${error}`) : null,
          workspaces.length === 0
            ? h('p', { className: 'pm-modal-empty' }, '还没有可用的工作区：请先在左侧栏添加工作区，再回来点「开始任务」。')
            : h('div', { className: 'pm-ws-list', role: 'listbox', 'aria-label': '工作区' },
                workspaces.map((workspace) => {
                  const label = workspaceLabel(workspace)
                  const path = typeof workspace.path === 'string' ? workspace.path : ''
                  const isBusy = busyId === workspace.workspaceId
                  return h('button', {
                    key: workspace.workspaceId,
                    type: 'button', role: 'option',
                    className: 'pm-ws-item' + (isBusy ? ' is-busy' : ''),
                    'aria-selected': isBusy, disabled: busy,
                    onClick: () => onPick(workspace),
                  },
                    h('span', { className: 'pm-ws-glyph', 'aria-hidden': true },
                      h('svg', {
                        width: 16, height: 16, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
                        strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round',
                      }, h('path', { d: 'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z' }))
                    ),
                    h('span', { className: 'pm-ws-text' },
                      h('span', { className: 'pm-ws-title' }, label),
                      path && path !== label ? h('span', { className: 'pm-ws-path' }, path) : null
                    ),
                    h('span', { className: 'pm-ws-state' }, isBusy ? '正在开启…' : '选择')
                  )
                })
              ),
          h('div', { className: 'pm-modal-foot' },
            h('span', { className: 'pm-modal-hint' }, '开始后会切到新会话；内容只预填在输入框里，不会自动发送。'),
            h('button', { type: 'button', className: 'pm-btn pm-btn--ghost', disabled: busy, onClick: onClose }, '取消')
          )
        )
      )
    }

    function TodoPanel(props) {
      const useWorkspacesHook = props && typeof props.useWorkspaces === 'function' ? props.useWorkspaces : null
      const workspaceSnapshot = useWorkspacesHook ? useWorkspacesHook((snapshot) => snapshot) : null
      const [data, setData] = useState(null)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [selectedId, setSelectedId] = useState(null)
      const [adding, setAdding] = useState(false)
      const [busyAction, setBusyAction] = useState(null)
      const [actionError, setActionError] = useState(null)
      const [activeTab, setActiveTab] = useState(null)
      const [taskTodo, setTaskTodo] = useState(null)
      const [taskBusyId, setTaskBusyId] = useState(null)
      const [taskError, setTaskError] = useState(null)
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
        if (!selectedId || taskTodo) return undefined
        const onKeyDown = (event) => { if (event.key === 'Escape') { setSelectedId(null); setActionError(null) } }
        document.addEventListener('keydown', onKeyDown)
        return () => document.removeEventListener('keydown', onKeyDown)
      }, [selectedId, taskTodo])

      const buckets = data ? data.buckets : null
      const items = useMemo(() => {
        if (!buckets) return []
        return BUCKETS.flatMap((bucket) => (buckets[bucket.key] && buckets[bucket.key].items) || [])
      }, [buckets])
      const selected = selectedId ? items.find((item) => item.id === selectedId) || null : null

      /** 写入成功后直接用返回的最新分组覆盖本地数据，并中止可能在途的旧刷新。 */
      const applyPayload = useCallback((payload) => {
        if (!mountedRef.current) return
        abortRef.current?.abort()
        setData(payload)
        setLoading(false)
        setError(null)
      }, [])

      const handleAdded = useCallback((payload) => {
        applyPayload(payload)
        setAdding(false)
        const key = bucketKeyOfTodo(payload.item, payload.today || localTodayYmd())
        if (key) setActiveTab(key)
      }, [applyPayload])

      const runAction = useCallback(async (name, task) => {
        if (busyAction) return
        setBusyAction(name)
        setActionError(null)
        try {
          const payload = await task()
          applyPayload(payload)
          if (name === 'delete') setSelectedId(null)
        } catch (err) {
          if (mountedRef.current) setActionError(messageOf(err))
        } finally {
          if (mountedRef.current) setBusyAction(null)
        }
      }, [busyAction, applyPayload])

      const handleConfirm = useCallback((item) => {
        runAction('confirm', () => requestJson('/confirm', { method: 'POST', body: { id: item.id } }))
      }, [runAction])

      const handleReopen = useCallback((item) => {
        runAction('reopen', () => requestJson('/reopen', { method: 'POST', body: { id: item.id } }))
      }, [runAction])

      const handleDelete = useCallback((item) => {
        runAction('delete', () => requestJson('/delete', { method: 'POST', body: { id: item.id } }))
      }, [runAction])

      /** 行内勾选框：已完成 → 取消完成（回到原时限桶）；待确认 → 确认完成；未完成 → 人工直接完成。 */
      const handleToggle = useCallback((item) => {
        const confirmed = item.status === 'done' && !!item.review && item.review.state === 'confirmed'
        if (confirmed) {
          runAction('reopen', () => requestJson('/reopen', { method: 'POST', body: { id: item.id } }))
        } else {
          runAction('complete', () => requestJson('/complete', { method: 'POST', body: { id: item.id } }))
        }
      }, [runAction])

      /** 抽屉编辑保存：成功更新列表；失败把异常抛回抽屉显示在表单内。 */
      const handleUpdate = useCallback(async (item, patch) => {
        const payload = await requestJson('/update', { method: 'POST', body: { id: item.id, ...patch } })
        applyPayload(payload)
        const key = bucketKeyOfTodo(payload.item, payload.today || localTodayYmd())
        if (key) setActiveTab(key)
      }, [applyPayload])

      const handleSelect = useCallback((id) => {
        setSelectedId(id)
        setActionError(null)
        setAdding(false)
      }, [])

      const handleCloseDrawer = useCallback(() => {
        setSelectedId(null)
        setActionError(null)
      }, [])

      const openTaskPicker = useCallback((item) => {
        setTaskTodo(item)
        setTaskError(null)
        setTaskBusyId(null)
        setAdding(false)
      }, [])

      const closeTaskPicker = useCallback(() => {
        if (taskBusyId !== null) return
        setTaskTodo(null)
        setTaskError(null)
      }, [taskBusyId])

      /** 选好工作区：打开/新开该工作区会话，把任务上下文预填进输入框；失败留在对话框里提示。 */
      const handlePickWorkspace = useCallback(async (workspace) => {
        if (!taskTodo || taskBusyId !== null) return
        const workspaceId = workspace && workspace.workspaceId
        if (!workspaceId) { setTaskError('工作区缺少标识，无法打开'); return }
        setTaskBusyId(workspaceId)
        setTaskError(null)
        try {
          const prompt = buildTaskPrompt(taskTodo, (data && data.today) || localTodayYmd())
          await openTaskSession(workspaceId, prompt)
          if (mountedRef.current) {
            setTaskTodo(null)
            setTaskBusyId(null)
          }
        } catch (err) {
          if (mountedRef.current) {
            setTaskError(messageOf(err))
            setTaskBusyId(null)
          }
        }
      }, [taskTodo, taskBusyId, data])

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
      // 首次加载默认停在第 1 个非空桶；用户点过页签后以用户选择为准（空桶也保持）
      const defaultTab = BUCKETS.find((bucket) => ((buckets && buckets[bucket.key] && buckets[bucket.key].count) || 0) > 0)
      const activeKey = activeTab && BUCKETS.some((bucket) => bucket.key === activeTab) ? activeTab : (defaultTab ? defaultTab.key : BUCKETS[0].key)
      const activeBucket = BUCKETS.find((bucket) => bucket.key === activeKey) || BUCKETS[0]
      const activeGroup = (buckets && buckets[activeKey]) || { count: 0, items: [] }
      const onTabKeyDown = (event, key) => {
        const index = BUCKETS.findIndex((bucket) => bucket.key === key)
        let next = null
        if (event.key === 'ArrowRight') next = BUCKETS[(index + 1) % BUCKETS.length]
        else if (event.key === 'ArrowLeft') next = BUCKETS[(index - 1 + BUCKETS.length) % BUCKETS.length]
        else if (event.key === 'Home') next = BUCKETS[0]
        else if (event.key === 'End') next = BUCKETS[BUCKETS.length - 1]
        if (!next) return
        if (event.preventDefault) event.preventDefault()
        setActiveTab(next.key)
        try {
          const el = document.getElementById('pm-tab-' + next.key)
          if (el && el.focus) el.focus()
        } catch { /* 无 DOM 环境忽略 */ }
      }

      return h('div', { className: 'pm-root' },
        h('style', null, PANEL_CSS),
        h('header', { className: 'pm-header' },
          h('div', { className: 'pm-heading' },
            h('h1', { className: 'pm-title' }, '待办'),
            subtitle ? h('span', { className: 'pm-subtitle' }, subtitle) : null
          ),
          h('div', { className: 'pm-actions' },
            h('button', {
              type: 'button',
              className: 'pm-btn pm-btn--primary pm-btn--small',
              'aria-expanded': adding,
              disabled: !data,
              onClick: () => {
                if (!adding) { setSelectedId(null); setActionError(null) }
                setAdding(!adding)
              },
            }, '＋ 新建'),
            h('button', {
              type: 'button',
              className: 'pm-btn pm-btn--small',
              disabled: loading,
              onClick: () => { reload(true) },
            }, loading ? '刷新中…' : '刷新')
          )
        ),
        error && data ? h('div', { className: 'pm-banner', role: 'alert' }, `刷新失败：${error}`) : null,
        actionError && !selected ? h('div', { className: 'pm-banner', role: 'alert' }, `操作失败：${actionError}`) : null,
        !data
          ? h('div', { className: 'pm-state', role: error ? 'alert' : 'status' },
              error ? `加载失败：${error}` : '正在加载待办…')
          : h('div', { className: 'pm-body' },
              h('div', { className: 'pm-list' },
                adding
                  ? h(AddForm, { today: data.today, onAdded: handleAdded, onCancel: () => setAdding(false) })
                  : null,
                buckets
                  ? h('div', { className: 'pm-tabs', role: 'tablist', 'aria-label': '待办分组' },
                      BUCKETS.map((bucket) => {
                        const count = (buckets[bucket.key] && buckets[bucket.key].count) || 0
                        const active = bucket.key === activeKey
                        const urgent = bucket.key === 'overdue' && count > 0
                        return h('button', {
                          key: bucket.key,
                          type: 'button',
                          role: 'tab',
                          id: 'pm-tab-' + bucket.key,
                          'aria-selected': active,
                          'aria-controls': 'pm-panel-' + bucket.key,
                          tabIndex: active ? 0 : -1,
                          className: 'pm-tab pm-tab--' + bucket.key + (urgent ? ' has-items' : '') + (active ? ' is-active' : ''),
                          onClick: () => setActiveTab(bucket.key),
                          onKeyDown: (event) => onTabKeyDown(event, bucket.key),
                        },
                          h('span', { className: 'pm-tab-label' }, bucket.label),
                          h('span', { className: 'pm-tab-count' + (count === 0 ? ' is-zero' : '') }, String(count))
                        )
                      })
                    )
                  : null,
                buckets
                  ? h('div', {
                      className: 'pm-tabpanel',
                      role: 'tabpanel',
                      id: 'pm-panel-' + activeKey,
                      'aria-labelledby': 'pm-tab-' + activeKey,
                    },
                      h(BucketSection, {
                        key: activeKey,
                        bucket: activeBucket,
                        items: activeGroup.items,
                        today: data.today,
                        selectedId,
                        onSelect: handleSelect,
                        onToggle: handleToggle,
                        onStart: openTaskPicker,
                        showHead: false,
                      })
                    )
                  : null
              ),
              selected
                ? h(TodoDrawer, {
                    key: selected.id,
                    item: selected,
                    today: data.today,
                    onClose: handleCloseDrawer,
                    onConfirm: handleConfirm,
                    onReopen: handleReopen,
                    onDelete: handleDelete,
                    onUpdate: handleUpdate,
                    onStart: openTaskPicker,
                    busyAction,
                    actionError,
                  })
                : null
            ),
        taskTodo
          ? h(WorkspacePicker, {
              todo: taskTodo,
              snapshot: workspaceSnapshot,
              busyId: taskBusyId,
              error: taskError,
              onPick: handlePickWorkspace,
              onClose: closeTaskPicker,
            })
          : null
      )
    }

    /* ------------------------------ 插件入口 ------------------------------ */

    function apply(ctx) {
      hostContext = ctx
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

      // 侧栏入口拖动排序（可选增强，依赖当前 DSH 版本；初始化失败不影响面板）
      ctx.effect(() => createSidebarSorter(ctx), 'dsh-pending-matters: sidebar drag sort')
    }

    return { inject: ['slots'], apply }
  },
})
