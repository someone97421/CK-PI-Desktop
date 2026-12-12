# MCP 连接器

连接器是「局域网远控 V2」内的可选模块，和原网页共用实际监听端口，默认 `7878`。主程序需要包含本次连接器接口；安装插件本身不能给旧主程序增加宿主能力。原网页、已登录设备、Browse 和旧本机 MCP 的地址与认证不变。

## 开启与地址

在远控插件设置中选择 **MCP 连接器**：

1. 开启 MCP 总开关。
2. 本机访问使用面板显示的实际地址。允许局域网连接默认关闭，需要从其他设备直接访问时再开启。
3. Key 客户端使用 `/mcp`；OAuth 客户端使用 `/mcp/oauth`。

以默认端口为例：

```text
Key:   http://127.0.0.1:7878/mcp
OAuth: http://127.0.0.1:7878/mcp/oauth
```

网页远控与 MCP 的局域网开关分别控制自己的请求。原网页开启时继续监听所有 IPv4 网卡。MCP 开启局域网而网页关闭时，仍共用同一监听器，但网卡方向的网页、网页登录和 WebSocket 请求不会因此开放。关闭 MCP 会断开 MCP 会话和事件连接，已经交给 Agent 的任务继续执行。

“局域网关闭”针对直接连接的 TCP 对端。用户主动配置在本机、转发到回环地址的 HTTPS 隧道仍可访问；服务不使用 `Forwarded` 或 `X-Forwarded-*` 推断公网地址或授权。

## Key

在管理页填写名称并生成 Key。新 Key 仅开启「可读」，可在该条记录上分别调整四项权限。管理页可随时显示和复制完整 Key，并查看创建和最近使用时间。Key 不与域名、IP 或端口绑定。

Key 及 OAuth 凭据通过主程序的系统安全存储加密保存，不放入插件普通设置或普通配置导出。系统安全存储不可用时会明确报错，不降级为明文保存。管理页是读取 Key 原文的入口；MCP 工具不提供密钥查询。

### Codex

在 Codex 配置中加入下面的服务器条目；实际地址以面板为准。环境变量中放完整 Key，地址里不带 Key。

```toml
[mcp_servers.pi_remote]
url = "http://127.0.0.1:7878/mcp"
bearer_token_env_var = "PI_REMOTE_MCP_KEY"
```

启动 Codex 的进程需能读取 `PI_REMOTE_MCP_KEY`。局域网客户端将地址改为面板显示的网卡地址；公网客户端使用自己的 HTTPS 域名。普通客户端只要支持 Streamable HTTP 和 `Authorization: Bearer <KEY>` 即可，不需要网页账号或 OAuth。

开关保存后，已连接会话也按最新授权列出和调用工具，无需重新登录；客户端若缓存了目录，可刷新工具列表。撤销凭据仍会断开对应连接。

## OAuth 与 Gemini、ChatGPT

先设置原远控账号和密码，再在 MCP 管理页填写 **OAuth 对外基址**，例如：

```text
https://assistant.example.com
```

基址由用户配置。服务不会创建隧道，也不会登记或推断域名。资源标识和服务器发现端点均以该值生成。支持 HTTPS；本机调试可用回环 HTTP 地址。修改基址后，既有 OAuth 授权失效，需要重新连接；Key 不变。

1. 开启 MCP 总开关和 OAuth 开关。
2. 让已有 HTTPS 隧道或反代转发至原远控端口。
3. 在 Gemini 网页端的「关联应用」或 ChatGPT 自定义应用中，填写面板显示的公网 OAuth 地址，例如 `https://assistant.example.com/mcp/oauth`。Gemini 的客户端 ID 和密钥留空，让它自动注册。
4. 只在自己的远控授权页输入远控账号密码。确认后，结果页会自动返回客户端；若没有跳转，点击「未自动跳转？点击继续」。授权码一分钟内有效，过期请从客户端重新发起，不要刷新旧表单。
5. 回到插件点击「刷新状态」。授权记录依次显示等待换取令牌、已签发令牌、已通过 MCP 认证。最后一项表示插件收到了有效凭据，不等于客户端已成功加载工具。可对每条记录单独调整权限或撤销。

关联未完成时，展开「OAuth 连接诊断」查看最近 20 步（仅内存，最新在前）。若停在返回授权码，检查浏览器回跳；若交换令牌失败，查看错误码；若令牌已签发，继续看初始化和获取工具列表的状态。没有有效授权码或令牌的记录显示为已失效，不会自动删除。

支持授权码、PKCE S256、客户端回调精确匹配、资源绑定、动态客户端注册和 HTTPS 客户端元数据文档。客户端元数据列出多种认证方式时，选择本服务支持的 `none`。授权码一次性使用；访问令牌有效期一小时，刷新令牌有效期三十天，刷新时轮换。重放旧刷新令牌会使同一授权下的令牌失效。

首次授权始终只读。授权请求参数、模型参数和客户端 scope 都不能代替管理页的提权操作。读取待审批状态不会替用户批准宿主工具；宿主已有运行和审批规则继续生效。

ChatGPT 自身可能保留工具列表缓存或要求操作确认。这不是连接器新增的逐次审批。实际可用入口取决于账号与工作区；只有真实 ChatGPT／Dot 的无人值守只读调用成功后，才能把午夜日报从网页切到 MCP。

## 同一条 HTTPS 反代

不需要新增端口或隧道。如果现有隧道已经转发整个远控站点，沿用它即可。如果只转发指定路径，应补上以下路径。基址含前缀（如 `/pi`）时，服务发现需同时转发 `/.well-known/oauth-authorization-server/pi` 和 `/pi/.well-known/oauth-authorization-server`，其余路径按面板地址与资源发现响应转发。

```text
/mcp
/mcp/oauth
/oauth/authorize
/oauth/token
/oauth/register
/oauth/revoke
/.well-known/oauth-protected-resource/mcp/oauth
/.well-known/oauth-protected-resource
/.well-known/oauth-authorization-server
```

反代需要保留 `Authorization`、`Mcp-Session-Id`、`MCP-Protocol-Version` 和 `Last-Event-ID`。不要缓存 MCP/OAuth 响应，不要缓冲事件流。以下为 Nginx 单域名、同端口示例，只增加 MCP/OAuth 路径，原网页配置继续保留：

```nginx
location ~ ^/(mcp(/oauth)?|oauth/(authorize|token|register|revoke)|\.well-known/(oauth-protected-resource(/mcp/oauth)?|oauth-authorization-server))$ {
    proxy_pass http://127.0.0.1:7878;
    proxy_http_version 1.1;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 3600s;
    proxy_set_header Connection "";
    proxy_set_header Authorization $http_authorization;
}
```

不要在访问日志中记录 Authorization、请求体或完整授权回调查询参数。HTTPS 证书、隧道和反代由用户维护。

## 工具与运行

Key 和 OAuth 的工具目录、直接调用、输入和返回格式一致。四项权限互不附带；全部关闭时工具目录为空。

- **可读**：项目、会话和模型信息；消息历史、日报、待办、用量、改动、产物、队列及运行状态；项目与工作区文件读取、运行事件及已有 OAuth 完成事件。不含终端输出。
- **收发消息**：发送、排队、立即发送、调整或取消队列项、回答问题；也保留已发布的项目选择、会话打开／创建／重命名／分叉／移动、模型切换及停止／中止运行。
- **编辑**：仅 `edit_project_files`。不会自动开启读取；单独使用时需已知文件版本和匹配原文。
- **终端**：`run_project_task`、`read_project_task_output`、`stop_project_task`，仅限已有固定项目任务，不是任意命令终端。

后台操作显式传 `projectId`／`sessionId`，只有“选择项目”“打开会话”才切换桌面焦点。临时会话真实落库且无项目归属，使用宿主独立 scratch。忙时修改模型会明确返回已排入下一轮，不修改当前轮。

创建、发送、入队可传 `idempotencyKey`：同一次请求重试时沿用同一编号，避免网络重试重复办事；同一编号配不同参数会返回冲突。停止和中止必须传 `sessionId`、`runId`，不会停止另一轮。任务接受回执不代表任务完成，应继续查询状态。

产物清单返回会话关联的产物 ID，`read_artifact` 使用该 ID 读取，单文件上限 1 MiB。读取未登记为产物的工作区文件，使用下面的工作区文件工具。

### 直接读取工作区文件

先通过 `list_sessions` 获取会话 ID。两个文件工具都使用该会话实际工作的本地目录：普通项目目录、独立工作副本、临时工作区，或者无项目会话的临时目录。无需切换桌面焦点或启动 Agent。文件路径可以是相对路径，或位于该目录内的绝对路径；指向目录外的链接和应用内部数据不可读取。SSH 远程工作区与外部原生会话暂不支持。

浏览根目录，工具名 `list_workspace_files`：

```json
{"sessionId":"会话ID","path":".","limit":50}
```

返回 `entries` 中每项的 `name`、`path`、`type`（file／directory／symlink／other），包含隐藏文件，不递归展开。下一页沿用同一目录，将 `nextOffset` 传作 `offset`；`nextOffset: null` 表示结束。目录内容变化后应重新从第一页获取。

读取文本，工具名 `read_workspace_file`：

```json
{"sessionId":"会话ID","path":"README.md"}
```

默认返回 UTF-8 原文，每次最多读取 64 KiB，可用 `maxBytes` 调整至 4 字节～1 MiB。返回 `content`、`encoding`、`sizeBytes`、`offset`、`bytesRead` 和 `nextOffset`。后续调用将 `nextOffset` 传作 `offset`，不要自行按字符数计算；中文和表情不会被切成乱码。文件正文不应用会话消息的字段过滤，因此源码标签、配置字段和隐藏文件也会原样提供；传输层仍隐藏连接器自身的明文凭据。

二进制或非 UTF-8 文件使用 `encoding: "base64"`：

```json
{"sessionId":"会话ID","path":"assets/image.png","encoding":"base64","maxBytes":1048576}
```

每段 Base64 分别解码后按顺序拼接即可恢复文件，文件总大小不受单次 1 MiB 限制。`nextOffset: null` 表示读完。这是工具返回的文件内容，不是公开下载链接；分页期间文件若被修改，应重新读取。更新主程序和插件后，客户端需重新连接、刷新工具列表，才能发现这两个新增工具。

### 批量读取和修改项目文件

有「可读」时可用 `list_projects` 获取 `projectId`，再用 `read_project_files` 读取；替换仅需「编辑」。这两个文件工具以项目目录为准，不需要会话，不切换桌面焦点，也不启动 Agent。

读取 UTF-8 文件用 `read_project_files`，行号从 1 开始，包含起止行；不传行号则请求整个文件：

```json
{"projectId":"项目ID","entries":[{"path":"README.md","startLine":1,"endLine":20},{"path":"src/index.ts"}]}
```

结果在 `results` 中，顺序与 `entries` 相同。成功项含完整文件的 SHA-256 `version`、带行号的 `content`、总行数 `totalLines` 和实际 `startLine`/`endLine`。每项最多返回 100 行，单项正文最多 8192 个 UTF-16 单元，每批共同上限 32768；需要续读时用 `nextStartLine`。`truncated` 表示请求范围没显示完整；`partialLine` 表示末行本身被截短，下一页从下一行开始。空文件没有起止行。仅处理不超过 1 MiB 的普通 UTF-8 文件，不返回二进制或应用内部存储。

用于精确替换时，请去掉显示用的行号，保留原有空格和换行。完整的连接器凭据会被遮蔽；`version` 针对磁盘原文件，隐藏标记不是可替换的原文。

修改用 `edit_project_files`。每个条目只做一次精确文本替换，`oldText` 须非空且唯一匹配，空的 `newText` 只移除匹配文本，不删除文件。同一文件的各条替换都传入本次读取的同一个 `version`，不要自行计算中间版本：

```json
{"projectId":"项目ID","entries":[{"path":"README.md","expectedVersion":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","oldText":"旧标题","newText":"新标题"},{"path":"README.md","expectedVersion":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","oldText":"过时说明","newText":""}]}
```

每批 1～16 项，`path` 最多 1024 字符，`oldText` 和 `newText` 各最多 8192 字符。请逐项检查回执：缺失、版本不符或原文无法唯一匹配等错误会标明对应文件，不会把其他文件的成功结果变成失败。同一文件只有全部替换成功才写入；发生冲突时先重读对应文件，再按新版本修改。

编辑结果按文件首次出现顺序返回，`entryIndexes` 是属于该文件的输入下标（从 0 开始）。成功项有新 `version` 和带定位行号的 `diff` 摘要，不回传整文件；失败项有 `code` 和 `message`。文件之间不构成整批事务。

跨 MCP 请求的同文件写入在宿主内互斥。若本地编辑器也在写这个文件，宿主会在提交前复核；不共享宿主锁的外部进程仍可能在最后复核与原子替换之间写入。请不要对正在被其他程序持续改写的文件使用此工具。

平台限制：macOS、Linux 允许解析仍留在项目内的符号链接；多重硬链接和越界路径会拒绝。Linux 需要可验证的挂载边界以及支持原子交换的文件系统。Windows 仅支持本地 NTFS，拒绝重解析点（含联接和符号链接）；编辑需要 NTFS 事务支持。无法保证边界或原子提交时不会降级为普通写入。

### 运行、读取和停止项目任务

三个工具均需「终端」，不创建会话。有「可读」时可从 `list_projects` 取 `projectId`，否则可直接使用已知 ID。

| 工具 | 示例参数 | 权限与结果 |
| --- | --- | --- |
| `run_project_task` | `{"projectId":"42","taskType":"git_log"}` | 终端。立即返回 `taskId` 和 `queued`，表示已接单，**不表示 Git 已运行成功**。启动不是幂等操作。 |
| `read_project_task_output` | `{"projectId":"42","taskId":"返回的 ID","cursor":0}` | 终端。返回 `output`、`nextCursor`、`hasMore`、`truncated`、状态与 `exitCode`。下一次使用 `nextCursor`；任务尚未结束但暂无新输出时，游标不动。 |
| `stop_project_task` | `{"projectId":"42","taskId":"返回的 ID"}` | 终端。仅停止该项目的这一个任务，重复停止不影响其他任务。运行中先发终止信号，2 秒后仍未退出则强制结束该进程组。 |

首版仅支持运行在 **macOS 桌面**上的独立本地 Git 仓库。`git_status` 按 Git 的两列状态码统计数量，不列文件名；`git_diff` 返回未暂存变更的增删统计，不含补丁；`git_log` 返回最近最多 20 次提交的短哈希和日期，不含作者或正文。`stdout` 只保留这些摘要；有 `stderr` 时只记一条诊断提示，不转发原文。客户端操作系统不限。

每项目最多同时 2 个任务，整台桌面最多 4 个，满额返回 `BUSY` 且不排队。状态为 `queued`、`running`、`stopping` 或终态 `exited`（成功）、`failed`、`stopped`；失败提供 `errorCode`，进程退出才有数字退出码。期限 60 秒，原始输出上限 4 MiB，过大的未换行输出同样会终止任务。每任务最多保留 32 条摘要，每页最多 8 条；游标落后时 `truncated: true`，从 `earliestCursor` 继续。终态记录保留最多 10 分钟，桌面最多保存 64 条任务记录；重启不恢复。任务和已登记的项目绑定，项目不匹配不能读、不能停。

执行使用可信的 Apple Command Line Tools Git 和固定的 `sandbox-exec` 只读策略，不继承宿主环境，不开放命令、参数数组、环境变量、交互终端、Git 写入、推送或部署。缺少隔离条件、使用链接工作树或不受支持的平台时拒绝，不退回普通 shell。项目登记不是对项目代码的执行授权：项目脚本即使名为 `test`、`typecheck`、`build`，仍可能执行有宿主权限的代码。现有项目配置没有独立的可信脚本入口，因此这些任务未开放，也不会争用共享构建输出。

## 进度与断线续读

先初始化 MCP 会话，再调用 `subscribe_run` 指定目标，然后在相同入口、相同凭据和 `Mcp-Session-Id` 下通过 GET 打开 `text/event-stream`。服务通过 `notifications/message` 发送 `logger: "run"` 的公开进度，只发该 MCP 会话订阅的运行。

事件包含 `sessionId`、`runId`、递增 `seq` 和连接器启动标识 `epoch`。也可以完全不用长连接，调用：

```json
{"sessionId":"会话ID","runId":"轮次ID","afterSeq":12,"epoch":"上次返回的epoch"}
```

将它作为 `get_run_events` 参数。返回的 `cursor` 用于下一次补读。缓存被淘汰、插件重启或游标越界时返回 `gap: true`、原因、快照和新游标，不假装中间事件完整。

文本增量按 `offset` 合并；带 `reset` 的帧替换相应公开文本。快照与实时事件可能重叠，应按轮次、消息 ID 和序号去重。隐藏思考、工具原始参数及凭据不进入公开事件。

## 日报查询

`list_work_updates(start,end,cursor)` 使用带时区的绝对时间戳，查询区间为 `[start,end)`。以消息发生时间分页，包含旧会话当天的新消息和无项目会话。返回项目、会话、消息／结果标识、时间、公开摘录及下一页游标。

例如查询北京时间 12 月 2 日：

```json
{"start":"2026-12-02T00:00:00+08:00","end":"2026-12-03T00:00:00+08:00"}
```

后续页沿用同一 start/end 并携带返回的 cursor。返回材料用于客户端整理日报，接口自身不另调用模型生成总结。读取失败或数据来源不完整时会明确标记，不能把失败当作“今天没有工作”。

## 验收记录

实际验证结果和外部接入阻塞见同目录 `MCP-VERIFICATION.md`。本轮不会自动修改现有午夜日报任务。

## ChatGPT Dot 的完成事件

在已有 OAuth 地址重新扫描 MCP，通过 `initialize` 的 `capabilities.events` 和 `events/list` 发现 `agent.completed`。`events/subscribe` 的 `arguments` 必须给出单个桌面 `sessionId`。授权范围与该账号的 `get_session` 一致。Dino 可使用只读授权。收到成功终态时，事件 `data` 仅含 `sessionId`、`runId` 和固定的 `status: "completed"`。

创建和续订使用同一授权、事件名、会话和回调地址。默认和最长有效期为 24 小时，`ttlMs` 可请求更短期限，`null` 也授予有限期限。请在 `refreshBefore` 前续订。公网上的 HTTPS 回调须通过签名挑战。替换密钥时重新验证，随后 5 分钟用新旧密钥双签。取消时原样传事件名、会话和回调地址，结果为 `{}`，重复取消也可成功。

关闭聊天页后，只要 Mac 助手、插件和 OAuth 入口继续运行，有效订阅仍可投递。重启后恢复原有未过期订阅及去重记录。`cursor` 为 `null`，停机期间的事件及中断的在途投递无法补发。临时网络错误、408、429 或 5xx 最多尝试三次，每次沿用同一 `eventId` 并重新签名。回调 2xx 表示接收端确认。最终是否触发 Dino，需要在 ChatGPT 核对。

**真实验收（待执行）**

1. 刷新 ChatGPT 插件发现，在 Events 中找到 `agent.completed`。
2. 让 Dino 只监控其专用测试会话的 `sessionId`，收到后只读汇报该轮完成。核对插件日志出现 `events/subscribe` 并记录订阅 ID。
3. 关闭聊天页，在另一个会话及专用会话分别完成一轮。按订阅 ID 核对只有专用会话投递，并记录回调 2xx。重新打开 Dino，核对实际收到的 `runId`、只读汇报和次数。
4. 让 Dino 取消监控，核对 `events/unsubscribe`，在同一会话再完成一轮。预期没有新回调或 Dino 汇报。另用测试授权复核撤销 grant 后的行为。验收记录只保留 ID 和状态。
