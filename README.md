# dsh-pending-matters

DeepSeek Harness（DSH）的待办插件：打开面板就能一眼看清还有哪些事要干。默认视图是一张按紧迫度分组的清单，不是日历，也不是看板。

## 设计原则

- 分组固定为：逾期 → 今天 → 未来 7 天 → 未排期 → 已完成；逾期区置顶并显示逾期计数。
- 列表行只显示标题、相对截止时间、优先级标记；描述与标签放进详情抽屉。
- Agent 调用 `done` 只会把待办置为 `done + review.pending`（面板显示“待确认”），必须由人在面板点“确认完成”或“退回清单”才最终落定；工具侧对 `confirm` / `reopen` 一律拒绝。
- 不做日历视图、不做 AI 拆解/执行/复盘、不做子任务层级、不做知识库/项目归属。

## 当前进度

- [x] 第一步：宿主侧 `lib/index.js`，注册 `todo` 工具，JSON 原子写存储。
- [x] 第二步：浏览器侧 `lib/client.js`，侧栏入口 + 分组清单 + 详情抽屉。
- [x] 第三步：快速录入命令 `/todo add <text>`。
- [ ] 第四步：完成确认面板交互（待确认徽标、确认/退回按钮）。

## 面板（第二步）

- `package.json` 声明 `dsh.client.platform: "web"` 与 `exports["./client"]`，由 DSH 客户端模块加载器加载。
- 侧栏 `sidebar.panellist` 入口 id 与主面板 `main` 的 key 同为 `pending-matters`，点侧栏「待办」图标切到主面板。
- 主面板固定五桶：逾期 → 今天 → 未来 7 天 → 未排期 → 已完成，每桶带计数；逾期置顶，只有它（且有逾期条目时）使用高饱和的 error token。
- 行内只渲染三个字段：标题、相对截止时间（今天 / 明天 / N 天后 / 逾期 N 天 / 未排期）、优先级标记（`!1`~`!3`，低饱和文本）。
- 点击行在右侧展开详情抽屉：状态、截止（绝对日期 + 相对表述）、优先级、描述、标签；`×` 或 `Esc` 关闭。
- 面板每 15 秒（页面可见时）以及窗口重新聚焦时刷新一次，右上角也有刷新按钮；刷新失败时保留已有列表并显示横幅。
- 只读接口：`GET /api/dsh-pending-matters/list` → `{ ok, today, generatedAt, buckets: { overdue, today, upcoming, unscheduled, done } }`，每桶 `{ count, items }`。浏览器侧不直接读写磁盘。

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

## 安装到 web profile 验证

```powershell
dsh plugin --profile web add link:E:\Agent\dsh-pending-matters
```

然后重启 `dsh web`。注意：`dsh plugin ... add` 只是 pnpm 安装，不会自动把包加入 `dsh.profile.bundles`；若插件没加载，在 Plugins 页用“添加本地目录”选择本目录，或把 `dsh-pending-matters` 加入 `C:\Users\000831\.dsh\profiles\web\package.json` 的 `dsh.profile.bundles`。

## 数据位置

待办保存在 `$DSH_HOME/todos.json`（未设置时是 `~/.dsh/todos.json`）。写入使用同目录临时文件 + rename。

## 工具 `todo`

| action | 说明 |
| --- | --- |
| `add` | 新增待办：`title` 必填，可选 `description`、`tags`、`due`（YYYY-MM-DD）、`priority`（1 最高 / 3 最低） |
| `list` | 按五个桶分组返回待办及计数 |
| `done` | 把待办置为 `done + review.pending`，等用户确认 |
| `confirm` / `reopen` | 仅用户可在面板触发；工具调用返回拒绝 |

## License

MIT © JackieDing
