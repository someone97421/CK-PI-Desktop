# 画布插件

在助手对话右侧连接 ThisIsACanvas。助手提供[通用视图、媒体与任务续行接口](../../docs/PLUGIN-EMBEDDING.md)，画布协议、连接、账号、确认单和产物验收由本插件与画布项目负责。

## Antigravity 和 Codex

两端使用同一份源码插件（`plugin.json`），无需安装或运行 PI，无第三方依赖。客户端需要能在 PATH 找到 Node.js 22 或更高版本。从仓库根目录按需安装：

```sh
# Antigravity
agy plugin install ./plugins/canvas-bridge

# Codex
codex plugin marketplace add .
codex plugin add canvas-bridge@this-is-a-canvas
```

重载客户端后说「打开画布」。Codex 只用浏览器打开 `canvas_open` 返回的当前进程链接，不在对话中内嵌画布。Antigravity 可使用侧栏，也可用浏览器打开该链接。不要直接打开 HTML 文件。填画布地址，NAS 展开账号栏登录。连接后动态加载画布工具；若客户端未刷新工具列表，保留记住连接并重载插件。画布规则由 `canvas_read_skill` 实时提供。

- 单个项目页可自动带入项目和页面，多个项目页请明确指定 ID。「复制选中」可粘贴到对话；宿主声明支持更新模型上下文时另有「引用选中」。不自动跨对话复用工作会话。
- 生成送审后在画布内确认。当前进程订阅整卡事件，在对应项目页提示进度和结算。可通过 `canvas_work_state` 或 `canvas_wait_for_work` 跟进，再用 `canvas_quick_review` 验收。不会自动向对话发消息或替人批准。PI 原生输入框标签、视口截图、审批卡及自动点评不随便携版提供。
- 「记住连接」按 MCP 客户端名在 `~/.canvas-bridge/` 明文保存最近的地址、账号、密码和 Agent 凭据，不读取 PI 数据。断开会移除记住的连接；退出客户端会关闭该进程的面板和转发端口。勿分享凭据文件和运行中的面板链接。

## PI-Desktop 使用

1. 画布随桌面应用内置，首次默认关闭。在「插件 → 已安装」中启用「画布」，再执行「打开画布」。升级时保留已有的启用状态。画布服务需包含 `/api/agent/tools` 与嵌入桥。
2. 输入主机地址和端口。普通 Web 免账号连接；NAS 使用有个人画布空间的账号。成功后保存历史地址、账号与密码，下次打开自动恢复。
3. 在画布首页选择项目。点击工具栏的抓取按钮引用选中节点，或拖动准星到节点。引用直接加入当前助手输入框，发送后仍显示 chip，点击可定位回对应连接和节点。
4. 点击相机，通过通用宿主接口 `view.capture` 与 `composer.insertAttachments` 将画布可视区域作为图片附件加入当前会话草稿。助手工具 `canvas_viewport_screenshot` 可将视口截图直接交给模型。
5. 工具栏或命令「断开画布连接」关闭当前会话连接并保留历史配置。主动断开后不会自动重连，需再次点击连接；其他助手会话不受影响。

源码插件没有运行时依赖和编译步骤。构建助手及画布、插件打包安装和真实连接验证分别进行；本目录不包含任何真实地址、密码或登录票据。

## 连接与数据

`connections.json` 位于 `pi.plugin.getDataPath()` 返回的插件私有数据目录，保存历史主机、账号密码、各助手会话的恢复开关、工具定义及卡片索引。首次连接取得 Agent Bearer，按助手会话和连接配置保存在同一文件，重连复用。凭据不传给面板、工具结果、消息引用或卡片索引。文件为本地明文 JSON，不依赖操作系统钥匙串，请勿分享。

每个助手会话拥有独立的本机回环 HTTP 转发端口。页面、素材和 WebSocket 通过同一转发层访问原主机，页面 Cookie 由该连接保管，从而兼容局域网 HTTP 在跨站 iframe 中无法发送 Strict/Lax Cookie 的情况。Agent 工具只使用 Bearer 与 NAS 票据，不使用页面身份执行业务工具。断开、禁用或卸载插件都会关闭转发端口和 WebSocket。

权限：`ui.view` 用于面板、截图与引用；`net.anyHost` 允许面板访问用户配置的画布及本机转发地址；`agent.tool.register` 注册画布工具；`agent.modelContext` 提供当前项目、页面、选中节点和视口的纯数据上下文。

## 画布协议

- 工具清单：`GET /api/agent/tools` → `{success:true,data:{tools:[{name,description,inputSchema}]}}`。
- 工具调用：`POST /api/agent/tools/call`，正文 `{name,arguments}` → MCP `CallToolResult`。直接复用服务器工具名、说明及参数；图片转换为宿主原生图片工具结果。
- NAS 工具请求使用成员的 `Authorization: Bearer …`，旧网关每次连接另取 `X-Canvas-Mcp-Ticket`。
- iframe 地址附加 `canvasEmbed=1&embedChannel=<随机频道>`。握手严格匹配 iframe 窗口、实际来源与频道，通过 `MessageChannel` 传递 RPC 和上下文，导航不借用助手内置浏览器。
- `context.get`、`selection.grab`、`node.grabAt`、`node.focus`、`project.open`、`disconnect` 的定义由画布 `docs/agent-canvas.md` 维护。
- 页面上下文附带 `pageId`。面板截图坐标由 iframe 相对坐标转换为插件顶层 CSS 坐标；节点引用包含连接、项目及节点 ID，不按名称猜测目标。
- 默认继承当前项目和同项目页面。引用节点时预激活 `canvas_quick_inspect`、`canvas_quick_review`、`canvas_quick_create_node`、`canvas_view_images`、`canvas_prepare_generation`、`canvas_wait_for_work` 和 `canvas_download_asset`。快速创建复用当前会话的 `workSessionId`，保留预校验明细。
- `canvas_quick_inspect` 在 `includeImages: true` 时默认请求缩略图，显式 `imageDetail: "original"` 沿用服务端单图规则。当前画布一次快查最多 10 个节点；对首批 6 个不同资产之后的部分，插件用 `canvas_view_images` 补取缩略图。返回数量以实际图片块为准，缺图时保留节点资料并给出数量；补取失败不丢弃首批结果。未声明 `imageDetail` 的服务保持原默认值，缺少看图工具时不发补取请求。
- `canvas_download_asset` 复用当前连接下载原件：单份传 `nodeId` 或 `assetId` 和 `filePath`，批量传 `nodeIds` 或 `assetIds` 和已有目录 `directory`，使用本机绝对路径，不覆盖已有文件。`canvas_view_video` 可传 `audioFilePath` 导出预览音轨到新 MP3 文件。
- `canvas_quick_review` 可同时传 `nodeIds`、`assetIds`，按顺序去重，节点每批 100 个、缩略图每批 6 张。超过 6 张图片时优先使用编号拼图，宿主不支持或合成失败则保留单图。`image` 是图片序号，`cell` 是该图内的格号，均从 1 开始。节点文本最多预览 1000 个字符；缺项、错误和截断见 `incomplete` 及各项详情。
- 视频只看带时间戳的抽样宫格，不代表逐帧检查。速览默认附首条可用 MP3，`includeAudio: false` 可关闭；单独查看时用 `canvas_view_video` 加 `includeAudio: true`。模型不支持音频时保留画面并说明原因。旧宿主或需要落盘时用 `audioFilePath` 导出，不覆盖同名文件。

## 生成与等待

`canvas_prepare_generation` 和开启 `prepareGeneration` 的 `canvas_quick_create_node` 默认立即返回。`pending` 是已送审、未提交；`tracked` 是已登记后台跟进。只有用户明确要求时才使用 `wait: "completed"` 或 `canvas_wait_for_work`，同步等待最多 85 秒，送审等待超时后尝试转后台。旧宿主沿用可用的任务检查能力。

支持 `chat.turn` 的宿主在送审回合按确认单展示节点、实际任务模型和进度，可逐项或整卡定位、批准和忽略。已有任务时「忽略其他」只处理剩余待确认项。历史索引只保存对话、回合、连接、项目、工作会话及确认单标识，展示时重新读取画布。

未打开项目时可以直接从对话确认。原项目正在编辑时，插件用一次性请求让面板调用 `confirmation.flush` 保存编辑，核对回执、当前页面和待确认项后，才用页面 Cookie 提交点击对应的操作。保存失败、超时或切换项目均不自动重试，请定位回原项目核对状态再操作。嵌入桥不提供审批 RPC，Agent 工具不提供批准或回合管理入口。

新宿主按工作会话订阅 SSE，重启恢复订阅；进度和状态变化只刷新对应轮次，结算或点评事件即时唤醒检查，未领取的事件任务每 60 秒补查一次。多个项目同时完成时分开回报，避免混用预览编号。新用户回合只忽略截至上一轮最后一张卡仍待处理的项，运行中任务继续跟进。整卡关闭后只点评真实成功作品和失败；预览读取失败时回报任务结果并注明未验收，纯忽略或取消不打扰。宿主正常结束点评轮次后逐卡确认，单卡确认失败不阻断其他卡。切换项目、切换或断开连接会停止跟进，不取消已提交的生成。旧轮询任务仍走原检查路径。

订阅中断时自动重连；会话不存在或身份失效时停止重复请求。重连时仅在凭据明确失效，或旧 NAS 缓存凭据申请票据返回 404 时，重新获取当前账号的 Key，不调用刷新接口。身份改变时会提示，旧任务不接管、不重发，仍可在画布查看。普通网络错误不更换身份。

## 维护边界

- 助手主程序不认识画布节点、NAS 账号或生成 Provider；其他插件可复用相同的媒体与任务接口。
- 本插件动态读取画布工具清单，不复制节点 Schema。连接旧版服务时明确报缺少接口。
- 画布项目负责页面身份、项目版本、节点与素材语义、供应商许可和人工确认。
- 当前静态实现需要通过真实 Electron 页面验证嵌入登录、素材与 WebSocket、准星抓取、chip 历史重建及缩放后的视口裁剪。未运行这些验证不能视为已验收。
