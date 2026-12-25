# Computer 插件公开契约 v0.5.0

插件 ID 为 `computer`，manifest API 版本为 `1.0.0`。当前不发布扩展服务，也没有主干或 QQ 的强依赖。所有业务动作通过一个临时模型工具或经过宿主认证的 Web API 进入同一任务引擎。

## 模型工具

`computer_task({ operations: [...] })`，`danger: full`。`operations` 必须有 1–16 个动作，仅接受各动作声明的字段，拒绝携带来源、权限、目录范围或可复用授权令牌。

| action | 主要参数 | 所需勾选 |
| --- | --- | --- |
| `list` | `path?`, `offset?`, `limit?` | read |
| `search` | `path?`, `query`, `content?`, `offset?`, `limit?` | read |
| `read` | `path`, `offset?`, `limit?` | read |
| `write` | `path`, `text`, `expectedSha256?`, `createOnly?` | write |
| `edit` | `path`, `find`, `replace`, `expectedSha256` | read + write |
| `delete` | `path`, `expectedSha256` | delete |
| `mkdir` | `path` | write |
| `backups` | `offset?`, `limit?` | read |
| `restore` | `backupId`, `expectedSha256?`, `createOnly?` | restore + write |
| `document` | `path`, `format`, `title`, `paragraphs`, `expectedSha256?`, `createOnly?` | write |
| `execute` | `runtime: "node"`, `code`, `inputs?`, `outputs?`, `timeoutSeconds?` | execute；有输入另需 read，有导出另需 write |
| `mouse` | `gesture`, `x`, `y`，其余字段按手势选取 | mouseControl |
| `browserTouchStatus` | 无。返回 `{ window: null }` 或含 `sessionId, width, height` 的 window | browserTouch |
| `browserTouch` | `sessionId, x, y, toX, toY, durationMs?` | browserTouch |
| `deliver` | `path` | read |

鼠标坐标以 Windows 虚拟桌面的物理像素表示，可为负值；字段均为整数，坐标范围 −32768 至 32767。移动与单击定位于 `x/y`。单击和拖动接受 `button`（默认 `left`，也可选 `right` 或 `middle`）。拖动另需 `toX/toY`，`durationMs` 可设为 50–2000，默认 300。滚动另需 `delta`，范围 −1200 至 1200 且非零，正数向上。各手势只接受对应的字段。

```json
{"operations":[{"action":"mouse","gesture":"drag","x":90,"y":240,"toX":200,"toY":240,"button":"left","durationMs":350}]}
```

成功步骤的 `result` 为 `{"status":"submitted","gesture":"drag"}`（gesture 对应请求）。Windows 配套程序通过私有进程管道接收手势，维护独立可见指针，按桌面坐标命中可见窗口。允许的输入是移动、单击、拖动及滚轮，目标由本机命中决定。拖动的松键仍寻址原受理窗口。遇到取消、目标变化或失联时停止后续步骤，无法确认结果时调用方应先核对实际应用。文件范围选项只约束文件代理，鼠标权限会作用于当前桌面的兼容窗口。

相对路径基于已授权工作目录。全部文件范围允许普通本地绝对路径，仍排除受保护目录。文本为 UTF-8；`read.offset` 与 `nextOffset` 是 UTF-16 字符位置，分页不拆分代理对。`read.truncated` 表示本页不是整个文件，不等于还有下一页；是否有下一页取决于 `nextOffset`。目录列表默认 50 条，最多 200 条；读取正文默认请求 16,000 个字符，`limit` 最多 65,536。起止位置为保护代理对可能稍作扩展，返回单元数可略超 `limit`。

`write`、`document`、导出和 `restore` 覆盖已有文件时需要当前 SHA-256；缺失文件若提供旧摘要则冲突。`edit.find` 必须恰好匹配一次。`delete` 仅接受普通文件。文档格式为 `docx`、`md`、`html`，路径扩展名必须一致。

写入、编辑、文档生成、恢复及执行输出导入均先检查原有摘要和 `createOnly` 等前置条件。即使目标内容相同，旧摘要不匹配或 `createOnly` 遇到已有文件仍然拒绝。通过检查并实际读取到相同内容后，返回 `outcome: "unchanged"`、`verified: true`；不写入、不创建备份，也不修改文件的修改时间。

内容发生变化时，文件结果的 `outcome` 为 `created`、`updated` 或 `restored`，只有最终目标文件读回与预期内容匹配后才返回 `verified: true`。这份核验仅说明当次读回的文件快照符合预期，不保证文件之后不会被其他程序改动。`delete`、`mkdir` 沿用各自原有结果，不因动作完成而附带文件内容已核验的含义。

最终读回失败或不匹配会抛出 `WRITE_UNVERIFIED`，任务标为失败；普通文件动作通过步骤 `error`、执行输出导入通过 `importError` 提示目标可能已经改变。调用者须先读取核对，不能自动重试，也不能把失败理解为目标未被改动。若已有旧版本备份，错误提示保留其 `backupId`，供核对或恢复。

目标文件已经原子创建或替换后，如果临时文件清理失败而未完成最终核验，也返回 `WRITE_UNVERIFIED`；即使随后清理重试成功，也不报告已核验。临时文件仍未清理时另外明确提示。不会通过删除目标文件来伪装回滚。网页保存请求期间锁定本次路径和正文，完整结束后恢复编辑，成功提示只对应已提交的内容。

`execute.inputs` 最多 16 项，每项 `{ path, name }`；`outputs` 最多 16 项，每项 `{ name, path, expectedSha256?, createOnly? }`。`name` 是临时目录中的简单文件名，不可包含目录、保留设备名或大小写重复项。脚本在临时目录启动，该目录起初只含输入副本。沙箱内的运行时文件位于另一个只读目录。输入总量不超过单文件上限，输出逐文件校验。`timeoutSeconds` 范围 1–300，实际不超过任务设置。

工具请求字符串累计最多 768,000 字节、6,000 个节点、嵌套深度 5；`text`/`code` 每字段最多 256,000 个字符，原生脚本进一步限制为 128 KiB。文档最多 2,000 段、每段 16,000 字符、总文字 512,000 字节。较大的资料应分步处理。

工具临时内容正常形态：

```json
{
  "id": "task-uuid",
  "state": "completed",
  "steps": [{ "action": "write", "ok": true, "result": { "outcome": "created", "verified": true } }]
}
```

`state` 为 `completed`、`failed` 或 `cancelled`；拒绝任务时为 `{ state: "rejected", error: { code, message }, retryAutomatically: false }`。外层工具调用 `ok` 仅表示协议调用完成，业务结果以这些字段为准。动作失败后不继续后续动作，已完成结果保留。

执行结果含 `executionMode`、`status`、`exitCode`、`stdout`、`stderr`、`truncated`、`elapsedMs`、`saved`、`outputsImported` 及可选失败说明。`status` 正常且 `exitCode === 0` 才能导出。`saved` 按原请求 `outputs` 顺序保留从第一项起已确认达到目标内容的连续前缀，每项区分 `unchanged` 与实际写入结果；`saved.length` 不能当成改写文件数。部分导出失败时保留该前缀并提供 `importError`，失败项本身可能已改变，必须先读取核对。清理失败提供失败状态或 `cleanupError`。超时和取消也不是成功。不得从“工具返回成功”或“文件生成成功”推断已向 QQ 发出文件。

整个工具临时返回超出 56,000 字节时省略正文并设置 `truncated: true`，保留部分导入及清理失败信息，以及结果中的 `verified` 标记。元数据仍然过大时也省略路径，保留原有兼容字段和单项文件动作的 `verified`；执行输出的逐项元数据被省略，不新增执行结果整体的 `verified` 标记。此时 `savedCount` 表示原请求 `outputs` 中从第一项起已经确认达到目标内容的连续项数，包含未改写项；新增 `unchangedCount` 表示该前缀中的未改写项数，`unchangedOutputs` 列出它们在原请求 `outputs` 中的一基序号。没有读回核验标记不能推断已核验。调用者应缩小读取范围核对结果，不能重放已完成动作。持久回执仅保留受信任务编号、状态、动作及成功标记，不保存路径、文件正文、命令或输出。

## 来源核验

- Web：宿主会话提供 `channel=web`、`account=local`、`origin.plugin=core`。
- QQ：宿主会话提供 `channel=qq`、`origin.plugin=qq`、数字发送者、对应 `direct:<sender>`。通过公开 `qq_list_recipients` 核验在线状态、当前账号、当前收件人及白名单成员，缺失或不一致时拒绝。
- 自主性：`channel=plugin`、`account=autonomy`、`origin.plugin=autonomy`，并额外要求 `autonomous` 勾选。

这些字段依赖正常宿主调用链；不是对恶意插件自行伪造 ToolSession 的认证协议。文件或网页内容、引用消息以及模型参数都不能改变这些核验规则。

每项任务在队列中真正开始时核验来源与最新授权。异步核验期间设置发生变化则重新核验；持续变化时拒绝。任务开始后保存固定动作及设置快照；后续工具调用属于新任务。当前无公开整轮任务 ID，不建立模型可填写的“继续旧授权”机制。

## Web

浏览器触点在主人从网页打开的专用 Chrome 窗口内有效。以顶层页面视口左上角为原点，坐标单位为 CSS 像素，可带小数，起终点必须处于当前视口且不同。时长为 100–5000 毫秒，默认 450 毫秒。模型先查询 `browserTouchStatus`，再携带返回的窗口编号；开窗、换目标由主人操作。该编号用于防止过期动作投到新窗口，每个任务仍需通过来源和能力核验。提交回执 `status: "submitted"` 表示浏览器接受手势，实际游戏效果取决于页面。发生中断时，应先核对棋盘。撤权后已开始批次可以完成，后续调用重新核验。

所有路由由 `ctx.web` 注册，继承宿主认证及 HTTP 桥接。不要将它们脱离宿主开放成无认证服务。

| 路由 | 用途 |
| --- | --- |
| `GET /plugins/computer/settings` | 设置和手动任务页面 |
| `GET /plugins/computer/api/state` | `{ revision, settings, availability, tasks, limitations }` |
| `POST /plugins/computer/api/settings` | `{ revision, settings }`，保存完整设置；并发冲突拒绝 |
| `POST /plugins/computer/api/task` | `{ operations, expectedRevision? }`，网页手动执行脚本时附带已显示的设置版本。启动前版本不一致则返回 409，不执行任务 |
| `GET /plugins/computer/api/browser-touch` | 查询专窗，响应 `{ window }` |
| `POST /plugins/computer/api/browser-touch/open` | `{ url }`，为主人指定的 HTTP(S) 网页打开专窗，响应 `{ window }` |
| `POST /plugins/computer/api/browser-touch/close` | `{ sessionId }`，关闭对应专窗，响应 `{ window: null }` |
| `GET /plugins/computer/download?token=...` | 当前会话及文件版本绑定的下载 |

POST 只接受 `application/json`，正文上限 1 MiB。错误返回 `{ error: { code, message } }`。状态接口的执行探测 `check: "files-only"` 仅验证代理和运行时文件存在，不是一次实际启动验收。两项安装能力返回 `available: false`。任务列表为内存中最近 100 项最小状态，重启不会恢复或重放任务。

设置通过 `ctx.config.read/save('computer.json')` 持久化。所有能力初始为 false，`scope=workspace`。设置版本仍为 1，完整保存须带 `executionMode`。新装以及缺少该字段的旧配置使用 `sandbox`，显式非法值拒绝加载或保存。只有在设置页选择并成功保存 `local` 才会关闭离线沙箱。模式不授予 `execute`，也不改变来源和权限核验。任务按启动时的设置快照执行，不接受任务参数指定模式，启动失败不会切换模式重试。

`local` 让 Node 和子命令使用宿主进程已有的本机权限，不申请提权。文件工具和显式 `inputs`、`outputs` 继续检查授权、范围和文件版本。本机脚本直接访问各盘、网络和系统设置时不经过文件工具，不受其目录和备份策略限制。`saved` 与 `outputsImported` 只描述映射导出，不代表脚本直接改动的范围或结果。

下载令牌随机生成、最多 100 个、30 分钟过期，只保存在内存中；停用清空。它不能绕过会话、当前读取授权和文件 SHA-256 检查。

## 对外部契约的需求

QQ 通用文件发送仍缺公开方法、文件输入约定和实际发送回执。本插件不会私调 OneBot、读取 QQ 私有配置或把本地路径当附件发出。需要提供方先给出公开契约，再接入此插件。

跨多次工具调用保留同一任务授权需要宿主提供不可由模型伪造的执行身份及生命周期。当前只支持固定批次。

网上冲浪插件的搜索、阅读和图片接口不等于通用文件下载，更不为其他子进程提供网络隔离。离线沙箱强制断网。本机执行没有这项隔离，联网能力取决于运行环境。视觉感知由视觉插件提供，独立鼠标仅消费调用方给定的坐标和手势。
