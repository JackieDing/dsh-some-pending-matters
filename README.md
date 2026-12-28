# dsh-pending-matters

DeepSeek Harness（DSH）的待办插件：打开面板就能一眼看清还有哪些事要干。默认视图是一张按紧迫度分组的清单，不是日历，也不是看板。

## 设计原则

- 分组固定为五个页签：逾期 → 今天 → 未来 7 天 → 未排期 → 已完成；页签带计数并吸附在列表顶部；逾期有内容时优先落在逾期页签，且只有它使用高饱和的 error 色。
- 列表行显示：左侧完成勾选框、标题、相对截止时间、优先级标记、最右「开始任务」图标（待确认条目另有「待确认」徽标）；描述与标签放进详情抽屉。
- Agent 调用 `done` 只会把待办置为 `done + review.pending`（面板显示“待确认”），必须由人在面板点“确认完成”或“退回清单”才最终落定；工具侧对 `confirm` / `reopen` 一律拒绝。
- 不做日历视图、不做 AI 拆解/执行/复盘、不做子任务层级、不做知识库/项目归属。

## 当前进度

- [x] 第一步：宿主侧 `lib/index.js`，注册 `todo` 工具，JSON 原子写存储。
- [x] 第二步：浏览器侧 `lib/client.js`，侧栏入口 + 分组清单 + 详情抽屉。
- [x] 第三步：快速录入命令 `/todo add <text>`。
- [x] 第四步：完成确认面板交互（待确认徽标、确认/退回按钮）。
- [x] 0.2.0：面板内直接新增 / 删除待办；侧栏入口可拖动排序。
- [x] 0.3.0：每行勾选框直接完成/取消完成；抽屉内编辑全部字段；删除/主按钮在深色主题下的对比度修复；完成态删除线样式。
- [x] 0.3.1：行内勾选等操作在没有打开抽屉时失败，也会在面板顶部显示「操作失败：…」提示（以前只在抽屉里显示）。
- [x] 0.4.0：「开始任务」——行内 ▶ 图标或抽屉按钮选择工作区，打开新会话并把待办信息预填进输入框；新增可选 `prdUrl` 字段（描述里的链接可兜底）；侧栏滚动时入口列表吸附在顶部。
- [x] 0.4.1：修复工作区选择弹框背景发灰的问题，改用实心面板色 `bg-layer-2`。
- [x] 0.5.0：布局改为页签式——五个固定分组一次只显示一个桶，页签更醒目、带计数、滚动时吸顶，数据多时不再全平铺在一页。
- [x] 0.5.1：选中页签改用主题的 `interactive-bg-active` 半透明叠加 + 边框高亮，去掉深色主题下刺眼的白底；逾期仍是唯一高饱和红。

## 面板（第二步）

- `package.json` 声明 `dsh.client.platform: "web"` 与 `exports["./client"]`，由 DSH 客户端模块加载器加载。
- 侧栏 `sidebar.panellist` 入口 id 与主面板 `main` 的 key 同为 `pending-matters`，点侧栏「待办」图标切到主面板。
- 主面板固定五桶做成页签栏：逾期 → 今天 → 未来 7 天 → 未排期 → 已完成，每页签带计数，一次只显示当前页签的条目；页签滚动时吸附在列表顶部。
  - 首次打开默认停在第 1 个非空桶（按上面的顺序），全空时停在逾期；用户点过页签后保持用户选择（即使该桶为空）。新建或编辑改期后自动切到条目新落入的桶。
  - 页签样式：未选中是次要色文字 + 低对比计数胶囊；选中是主题交互高亮底色 `interactive-bg-active` + `border-l2` 边框 + 加粗文字，不使用实心白/黑块；支持 `←/→/Home/End` 键盘切换。
  - 逾期页签是唯一高饱和强调：有逾期条目时未选中为红字红计数，选中时整块 error 色底；无逾期条目时与其他页签一样中性。
- 行内：最左是方形勾选框，右侧三列为标题、相对截止时间（今天 / 明天 / N 天后 / 逾期 N 天 / 未排期）、优先级标记（`!1`~`!3`，低饱和文本）；`done + review.pending` 的条目会在相对时间前多一个低饱和的「待确认」徽标。
- 点击行在右侧展开详情抽屉：状态、截止（绝对日期 + 相对表述）、优先级、描述、标签；`×` 或 `Esc` 关闭。
- 面板每 15 秒（页面可见时）以及窗口重新聚焦时刷新一次，右上角也有刷新按钮；刷新失败时保留已有列表并显示横幅。
- 接口：`GET /api/dsh-pending-matters/list` → `{ ok, today, generatedAt, buckets: { overdue, today, upcoming, unscheduled, done } }`，每桶 `{ count, items }`。浏览器侧不直接读写磁盘。

### 面板内新增 / 删除（0.2.0）

- 标题栏「＋ 新建」展开内联表单：标题必填，截止日期（可选，带「今天 / 明天」快捷）、优先级（无 / !1 高 / !2 中 / !3 低），可展开填描述与标签（逗号分隔）；回车或「添加」提交，`Esc` 取消。
- 抽屉底部「删除待办」→ 二次确认（「取消 / 确认删除」）后硬删除，从 `todos.json` 移除，不可恢复。删除只在面板提供，`todo` 工具没有 delete。
- 抽屉右上角「编辑」可修改标题、截止日期、优先级、描述、标签（保存 / 取消，`Esc` 取消；标题不能为空）。

### 勾选框与完成态（0.3.0）

- 每行最左侧的方形勾选框：未完成是空心框；点一下由人直接完成（状态直接落到 `done + review.confirmed`，因为这就是人工确认本身）。
- 待确认条目（Agent 标了完成）的勾选框是虚线框 + 淡勾，点一下等于「确认完成」。
- 已完成的条目是实心勾 + 标题删除线、次要色，右侧时间和优先级也降透明度；再点一下取消勾选，恢复未完成并按原截止日期回到对应桶（`review` 清空）。
- 颜色全部走主题 token：实心按钮用 `label-primary` 背景配 `label-primary-inverted` 文字（与侧栏自身一致），避免深色/自定义背景下文字与底色同色；删除按钮使用 `state-error-primary` 的描边/实心危险样式。

### 确认完成（第四步）

- 待确认条目带「待确认」徽标（仍在原时限桶里）；打开抽屉后出现「确认完成 / 退回清单」：
  - 确认完成：`review.state = confirmed`，条目进入「已完成」桶；
  - 退回清单：恢复 `status = open`、清空 `review`，按原 `due` 回到对应桶。
- 只有面板能触发；`todo` 工具调用 `confirm` / `reopen` 一律拒绝。

### 开始任务（0.4.0）

- 入口：每行最右侧的 ▶ 图标，或详情抽屉里的「▶ 开始任务」按钮。点击后弹出工作区选择对话框（工作区名称 + 路径；没有工作区时提示先添加）。
- 选定工作区后调用 `ctx.uiWorkspace.openWorkspace(workspaceId, beforeOpen)` 打开/新开该工作区的会话，并在 `beforeOpen` 里用 `conversation.input.requestDraftInitialization(binding, { prompt, whenDraftExists: 'replace' })` 把上下文预填到新会话输入框；**只预填、不自动发送**，核对/修改后回车开始。
- 上下文模板：

  ```text
  请帮我推进这条待办：

  【任务】{标题}

  【PRD / 参考链接】
  {prdUrl；没有则取描述里第一个 http(s) 链接；都没有写（无）}

  【描述】
  {描述 或（无）}

  【其他信息】
  截止：{YYYY-MM-DD（相对今天） 或 未排期}
  优先级：{!1（高）/ !2（中）/ !3（低） 或 未设置}
  标签：{a、b 或 无}

  请先阅读以上上下文，梳理实施计划并开始执行。
  ```

- PRD 链接：新增可选字段 `prdUrl`，可在新建表单的「描述与标签」区、抽屉「编辑」里填写；抽屉里展示为可点击链接。未填时抽屉与模板都会尝试取描述里的第一个链接。
- 失败提示：打开工作区会话失败、新会话输入框不可写入、缺少接口等，错误显示在工作区对话框里的「开始任务失败：…」，对话框保留以便重试或换工作区。
- 依赖说明：`openWorkspace` 是公开注入的客户端服务接口，`conversation.input.requestDraftInitialization` 是 DSH 当前版本写入新会话草稿的入口（与官方 `startSession` 同一路径），属内部运行时调用，DSH 大版本升级后若改名需适配。

### 侧栏入口拖动排序（0.2.0）

- 安装后左侧那几个全局面板入口（插件、插件市场、自动化任务、上下文洞察、待办、MCP 连接器……）可直接按住上下拖：拖动时目标行显示插入指示线，松手立即生效；点击仍是切换面板。
- 「更多」固定在最后、不参与排序；未固定（收在「更多」里）的入口重新固定后按新顺序出现。
- 顺序存到 `$DSH_HOME/pending-matters-sidebar-order.json`，重启保留；之后新装的插件默认排在末尾。
- 侧栏滚动时，全局面板入口列表（含「待办」）会吸附在顶部（`position: sticky` + 侧栏背景色），不会因为滚到下面的工作区/会话列表而消失。
- 实现说明：DSH 0.4.0-rc.1 没有公开的侧栏排序 API，侧栏只按各入口注册的 `options.order` 升序渲染。本插件在客户端读取 `ctx.slots.entriesOfSlot('sidebar.panellist')` 的条目对象，改写各条目的 `options.order` 并触发一次 slot 变更通知让侧栏重新同步，同时在侧栏行上挂拖拽事件。这依赖当前版本的运行时对象与 DOM 结构，**DSH 升级后可能失效**（失效时只是不能拖，待办面板不受影响）。

### 本地接口一览

`base = /api/dsh-pending-matters`；POST 必须带 `x-dsh-pending-matters: 1` 请求头（防跨站简单请求），请求体为 JSON 对象：

| 方法与路径 | 说明 |
| --- | --- |
| `GET /list` | 五桶分组 + 计数 + `today` + `generatedAt` |
| `POST /add` | 新增（字段同 `todo add` 工具），返回最新分组 + `item` |
| `POST /delete` | `{ id }` 硬删除，返回最新分组 + `deletedId` |
| `POST /confirm` | `{ id }` 确认完成（仅 `done + pending`），返回最新分组 + `item` |
| `POST /complete` | `{ id }` 面板勾选框用：`open`/`pending` → `done + confirmed`，已确认幂等 |
| `POST /reopen` | `{ id }` 退回/取消完成：`pending`/`confirmed` → `open`（清空 `review`），已 `open` 幂等 |
| `POST /update` | `{ id, title?, description?, tags?, prdUrl?, due?, priority? }` 编辑字段（`prdUrl/due/priority` 传 `null` 清除；忽略 `status/review` 等非编辑字段） |
| `GET /sidebar-order` | 读取侧栏自定义顺序，默认 `[]` |
| `POST /sidebar-order/save` | `{ order: string[] }` 保存侧栏顺序（去重、最多 100 项） |

## 快速录入 `/todo add`（第三步）

在会话输入框里直接敲 slash 命令：

```text
/todo add 交周报 明天 !1
/todo add 交水电费 今天
/todo add 整理报销 逾期 !3
/todo add 想想年度目标
```

解析规则（按空白分词，标记位置不限）：

- `今天` → 截止今天；`明天` → 截止明天；`逾期` → 截止昨天（直接落在逾期桶）。
- `!1` / `!2` / `!3`（也接受全角 `！1` 等）→ 优先级 1（最高）/ 2 / 3。
- 只有**独立成词**的日期词和优先级标记才会被识别；其余词按原顺序用单个空格拼回标题。
  所以 `处理逾期账单 今天` 的标题是「处理逾期账单」，`今天` 才是日期标记。
- 不写日期词即未排期；不写优先级就不带标记。
- 日期词或优先级各只能写一个；`!4` 之类非法优先级、只有标记没有标题，都会返回带用法的错误提示。
- 只支持 `add` 子命令；`confirm` / `reopen` 等仍只能在面板里点，命令侧不提供。

命令由宿主直接落盘，不经过模型、不加 token；成功后会回一行“已添加待办：…”。面板最多 15 秒自动刷新到新条目，也可点右上角「刷新」立即看。

## 安装

直接用 GitHub 或 npm 安装，不需要本地文件夹。`dsh plugin ... add` 在 pnpm 成功后会自动把声明了 `dsh.bundle` 的新依赖写进该 profile 的 `dsh.profile.bundles`，不需要手工编辑 profile；包内已有构建好的 `lib/index.js` 与 `lib/client.js`，仓库安装不需要构建步骤。

### 从 GitHub 安装

```powershell
dsh plugin --profile web add github:JackieDing/dsh-some-pending-matters
```

等价写法：`dsh plugin --profile web add https://github.com/JackieDing/dsh-some-pending-matters`。需要锁定某个提交时在末尾加 `#<commit>`，例如 `github:JackieDing/dsh-some-pending-matters#<commit-sha>`。

### 从 npm 安装

```powershell
dsh plugin --profile web add dsh-pending-matters
```

（当前已发布 `0.1.0`；`0.2.0` 发布后同名安装即最新版本。）

### 重启并验证

安装成功后重启 `dsh web`：左侧栏出现「待办」图标，主面板是五桶分组清单；会话里敲 `/todo add 交周报 明天 !1` 会直接落盘并在面板里出现。

## 数据位置

待办保存在 `$DSH_HOME/todos.json`，侧栏排序保存在 `$DSH_HOME/pending-matters-sidebar-order.json`（未设置 `DSH_HOME` 时是 `~/.dsh`）。写入都使用同目录临时文件 + rename 原子写，同一进程内的写操作串行排队。

## 工具 `todo`

| action | 说明 |
| --- | --- |
| `add` | 新增待办：`title` 必填，可选 `description`、`tags`、`prdUrl`（http/https 链接）、`due`（YYYY-MM-DD）、`priority`（1 最高 / 3 最低） |
| `list` | 按五个桶分组返回待办及计数 |
| `done` | 把待办置为 `done + review.pending`，等用户确认 |
| `confirm` / `reopen` | 仅用户可在面板触发；工具调用返回拒绝 |

## License

MIT © JackieDing

## 发布到 npm（维护者）

```powershell
npm login          # 或配置带 publish 权限的 NPM_TOKEN
npm pack --dry-run # 确认包内是 lib/、cordis.patch.yml、README、LICENSE
npm publish
```
