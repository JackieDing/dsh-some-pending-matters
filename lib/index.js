/**
 * dsh-pending-matters —— 宿主侧入口。
 *
 * 职责边界：
 *   - 注册 `todo` 工具（add / list / done / confirm / reopen）
 *   - 待办持久化到 $DSH_HOME/todos.json（同目录临时文件 + rename 原子写）
 *   - confirm / reopen 只能由用户通过面板触发，工具侧一律拒绝
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const name = 'dsh-pending-matters'
export const inject = ['tools']

const STORE_VERSION = 1
const ACTIONS = ['add', 'list', 'done', 'confirm', 'reopen']
const PRIORITIES = [1, 2, 3]
const BUCKETS = ['overdue', 'today', 'upcoming', 'unscheduled', 'done']
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** 与 dsh-mobile-bridge 一致：DSH_HOME 优先，否则 ~/.dsh。 */
export function resolveDshHome() {
  const configured = process.env.DSH_HOME
  return resolve(configured?.trim() ? configured : join(homedir(), '.dsh'))
}

export function storePath() {
  return join(resolveDshHome(), 'todos.json')
}

/** 本地日期字符串（YYYY-MM-DD），分组按本地时区零点切分。 */
export function localDateString(date = new Date()) {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 校验 YYYY-MM-DD 是真实存在的日历日期。 */
function isValidDate(value) {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false
  const [y, m, d] = value.split('-').map(Number)
  const date = new Date(y, m - 1, d)
  return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d
}

/** 计算一条待办落在哪个桶；待确认条目仍留在原本的时限桶，不新增分组。 */
export function bucketOf(todo, today = localDateString()) {
  if (todo.status === 'done' && todo.review?.state === 'confirmed') return 'done'
  if (!todo.due) return 'unscheduled'
  if (todo.due < today) return 'overdue'
  if (todo.due === today) return 'today'
  return 'upcoming'
}

/** 把条目按五个桶分组，桶内保持存储顺序。 */
export function groupTodos(todos, now = new Date()) {
  const today = localDateString(now)
  const buckets = Object.fromEntries(BUCKETS.map((key) => [key, []]))
  for (const todo of todos) buckets[bucketOf(todo, today)].push(todo)
  return buckets
}

function emptyStore() {
  return { version: STORE_VERSION, todos: [] }
}

async function readStore() {
  const file = storePath()
  let raw
  try {
    raw = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyStore()
    throw error
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    throw new Error(`待办存储 ${file} 不是合法 JSON：${error?.message ?? error}`)
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.todos)) {
    throw new Error(`待办存储 ${file} 格式不符：缺少 todos 数组`)
  }
  return { version: STORE_VERSION, todos: parsed.todos }
}

/** 原子写：先写同目录临时文件，再 rename 覆盖正式文件。 */
async function writeStore(store) {
  const file = storePath()
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  const data = JSON.stringify({ version: STORE_VERSION, todos: store.todos }, null, 2)
  try {
    await writeFile(tmp, data, 'utf8')
    await rename(tmp, file)
  } catch (error) {
    await unlink(tmp).catch(() => {})
    throw error
  }
}

/** 串行化读-改-写，避免同一进程内的并发写互相覆盖。 */
let writeChain = Promise.resolve()
function serialize(task) {
  const run = writeChain.then(task, task)
  writeChain = run.then(() => undefined, () => undefined)
  return run
}

function addTodo(input) {
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title) throw new Error('add 需要非空的 title')

  const description = typeof input.description === 'string' ? input.description.trim() : ''
  const tags = input.tags === undefined ? [] : input.tags
  if (!Array.isArray(tags) || tags.some((tag) => typeof tag !== 'string')) {
    throw new Error('tags 必须是字符串数组')
  }

  let due = null
  if (input.due !== undefined && input.due !== null && input.due !== '') {
    if (!isValidDate(input.due)) throw new Error('due 必须是 YYYY-MM-DD 格式的真实日期')
    due = input.due
  }

  let priority = null
  if (input.priority !== undefined && input.priority !== null) {
    if (!PRIORITIES.includes(input.priority)) throw new Error('priority 只能是 1、2 或 3')
    priority = input.priority
  }

  const now = new Date().toISOString()
  return {
    id: `t-${randomUUID().slice(0, 12)}`,
    title,
    description,
    tags: [...tags],
    due,
    priority,
    status: 'open',
    review: null,
    createdAt: now,
    updatedAt: now,
  }
}

function markDone(todo) {
  if (todo.status === 'done' && todo.review?.state === 'confirmed') {
    throw new Error(`待办 ${todo.id} 已确认完成，不能再标记完成`)
  }
  if (todo.status === 'done' && todo.review?.state === 'pending') return todo
  const now = new Date().toISOString()
  return {
    ...todo,
    status: 'done',
    review: { state: 'pending', requestedAt: now },
    updatedAt: now,
  }
}

/** 生成 list 的分组结果：五个桶 + 每桶计数。 */
function listResult(todos) {
  const buckets = groupTodos(todos)
  return {
    buckets: Object.fromEntries(BUCKETS.map((key) => [key, { count: buckets[key].length, items: buckets[key] }])),
  }
}

async function addAndPersist(args) {
  return serialize(async () => {
    const store = await readStore()
    const todo = addTodo(args)
    store.todos.push(todo)
    await writeStore(store)
    return { ok: true, item: todo }
  })
}

async function doneAndPersist(args) {
  return serialize(async () => {
    const store = await readStore()
    const id = typeof args.id === 'string' ? args.id.trim() : ''
    if (!id) throw new Error('done 需要非空的 id')
    const index = store.todos.findIndex((todo) => todo?.id === id)
    if (index < 0) throw new Error(`未找到待办：${id}`)
    const next = markDone(store.todos[index])
    if (next !== store.todos[index]) {
      store.todos[index] = next
      await writeStore(store)
    }
    return { ok: true, item: next }
  })
}

const todoTool = {
  name: 'todo',
  description:
    '管理用户的待办清单。action=add 新增待办；list 按紧迫度分组列出；done 标记完成，条目进入“待确认”，仍需用户在面板里确认或退回。confirm 和 reopen 只能由用户在面板触发，Agent 调用会被拒绝。列表行只展示标题、截止时间和优先级，描述与标签属于详情。',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ACTIONS,
        description: '操作：add / list / done / confirm / reopen；其中 confirm、reopen 会被拒绝。',
      },
      id: { type: 'string', description: 'done 时的待办 id（来自 add 或 list 的结果）。' },
      title: { type: 'string', description: 'add 时的待办标题，必填。' },
      description: { type: 'string', description: 'add 时的详细描述，可选，仅详情展示。' },
      tags: { type: 'array', items: { type: 'string' }, description: 'add 时的标签，可选。' },
      due: { type: 'string', description: 'add 时的截止日期，YYYY-MM-DD（本地日期），可选。' },
      priority: { type: 'integer', enum: PRIORITIES, description: 'add 时的优先级：1 最高，3 最低，可选。' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  output: {
    schema: { type: 'object', additionalProperties: true },
    render(_args, value) {
      return [{ type: 'text', text: JSON.stringify(value) }]
    },
  },
  async execute(args) {
    const action = typeof args?.action === 'string' ? args.action : ''
    if (!ACTIONS.includes(action)) throw new Error(`未知 action：${action}`)
    if (action === 'confirm' || action === 'reopen') {
      throw new Error(`action "${action}" 只能由用户在待办面板里触发，工具侧拒绝执行。`)
    }
    if (action === 'list') return listResult((await readStore()).todos)
    if (action === 'add') return addAndPersist(args)
    return doneAndPersist(args)
  },
}

/** 面板读取接口的统一前缀。 */
export const API_BASE = '/api/dsh-pending-matters'

/** 统一 JSON 响应：禁止缓存，避免面板读到旧的待办列表。 */
function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * GET /api/dsh-pending-matters/list —— 供面板渲染分组清单的只读接口。
 * 写操作（confirm/reopen）留到第四步，且只能经由面板触发。
 */
async function handleList(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('allow', 'GET')
    sendJson(res, 405, { ok: false, error: 'method not allowed' })
    return
  }
  try {
    const store = await readStore()
    sendJson(res, 200, {
      ok: true,
      today: localDateString(),
      generatedAt: new Date().toISOString(),
      ...listResult(store.todos),
    })
  } catch (error) {
    sendJson(res, 500, { ok: false, error: error?.message ?? String(error) })
  }
}

export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(todoTool), 'dsh-pending-matters: todo tool')

  // webServer 只在带 Web GUI 的组合里存在：有它才挂面板读取接口，没有就只留 todo 工具。
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => {
      const disposers = [
        webCtx.webServer.register({ kind: 'exact', path: `${API_BASE}/list`, handler: handleList }),
      ]
      return () => {
        for (const dispose of disposers) {
          try { dispose() } catch { /* 卸载阶段路由可能已被释放 */ }
        }
      }
    }, 'dsh-pending-matters: web routes')
  })
}
