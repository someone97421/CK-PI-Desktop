# 画布插件

在助手对话右侧连接 ThisIsACanvas。助手核心只提供通用视图截图、结构化引用与附件追加，画布协议、连接、账号和任务处理都在本插件与画布项目中。宿主接口见 [插件视图截图、会话引用与附件追加](../../docs/PLUGIN-EMBEDDING.md)。

## 使用

1. 在支持 `viewCapture`、`composerInsertReferences`（以及截图入框所需的 `composerInsertAttachments`）的助手版本中安装本目录插件，启用后执行「打开画布」。画布服务需包含 `/api/agent/tools` 与嵌入桥。
2. 输入主机地址和端口。普通 Web 免账号连接；NAS 使用有个人画布空间的账号。成功后保存历史地址、账号与密码，下次打开自动恢复。
3. 在画布首页选择项目。点击工具栏的抓取按钮引用选中节点，或拖动准星到节点。引用直接加入当前助手输入框，发送后仍显示 chip，点击可定位回对应连接和节点。
4. 点击相机，通过通用宿主接口 `view.capture` 与 `composer.insertAttachments` 将画布可视区域作为图片附件加入当前会话草稿。助手工具 `canvas_viewport_screenshot` 可将视口截图直接交给模型。
5. 工具栏或命令「断开画布连接」关闭当前会话连接并保留历史配置。主动断开后不会自动重连，需再次点击连接；其他助手会话不受影响。

源码插件没有运行时依赖和编译步骤。构建助手及画布、插件打包安装和真实连接验证分别进行；本目录不包含任何真实地址、密码或登录票据。

## 连接与数据

`connections.json` 位于 `pi.plugin.getDataPath()` 返回的插件私有数据目录，保存历史主机、对应账号密码、各助手会话的恢复开关和已发现的工具定义。密码不放进工具结果、消息引用或普通插件设置。当前版本使用本地 JSON 保存，不依赖操作系统钥匙串。

每个助手会话拥有独立的本机回环 HTTP 转发端口。页面、素材和 WebSocket 通过同一转发层访问原主机，页面 Cookie 由该连接保管，从而兼容局域网 HTTP 在跨站 iframe 中无法发送 Strict/Lax Cookie 的情况。普通版自动创建 Agent 凭据；NAS 登录后额外申请账号路由票据。Agent 工具只使用 Bearer 与 NAS 票据，不使用页面身份执行业务工具。断开、禁用或卸载插件都会关闭转发端口和 WebSocket。

权限：`ui.view` 用于面板、截图与引用；`net.anyHost` 允许面板访问用户配置的画布及本机转发地址；`agent.tool.register` 注册画布工具；`agent.modelContext` 提供当前项目、页面、选中节点和视口的纯数据上下文。

## 画布协议

- 工具清单：`GET /api/agent/tools` → `{success:true,data:{tools:[{name,description,inputSchema}]}}`。
- 工具调用：`POST /api/agent/tools/call`，正文 `{name,arguments}` → MCP `CallToolResult`。直接复用服务器工具名、说明及参数；图片转换为宿主原生图片工具结果。
- NAS 工具请求同时携带 `Authorization: Bearer …` 和 `X-Canvas-Mcp-Ticket`。
- iframe 地址附加 `canvasEmbed=1&embedChannel=<随机频道>`。握手严格匹配 iframe 窗口、实际来源与频道，通过 `MessageChannel` 传递 RPC 和上下文，导航不借用助手内置浏览器。
- `context.get`、`selection.grab`、`node.grabAt`、`node.focus`、`project.open`、`disconnect` 的定义由画布 `docs/agent-canvas.md` 维护。
- 页面上下文附带 `pageId`。面板截图坐标由 iframe 相对坐标转换为插件顶层 CSS 坐标；节点引用包含连接、项目及节点 ID，不按名称猜测目标。
- 默认继承当前项目和同项目页面。引用节点时预激活 `canvas_quick_inspect`、`canvas_quick_create_node`、`canvas_view_images`、`canvas_prepare_generation`、`canvas_wait_for_work` 和 `canvas_download_asset`。快速创建复用当前会话的 `workSessionId`，保留预校验明细。
- `canvas_download_asset` 复用当前连接下载原件：单份传 `nodeId` 或 `assetId` 和 `filePath`，批量传 `nodeIds` 或 `assetIds` 和已有目录 `directory`，使用本机绝对路径，不覆盖已有文件。`canvas_view_video` 可传 `audioFilePath` 导出预览音轨到新 MP3 文件。

## 生成与等待

画布保留人工确认。`canvas_prepare_generation` 和开启 `prepareGeneration` 的 `canvas_quick_create_node` 默认等待确认及任务结果，最长 85 秒，期间维持心跳。传 `wait: "none"` 可在准备后立即返回；需要结果时，用原工作会话 ID 调用 `canvas_wait_for_work`，不重复提交。

取消工具或断开连接会取消等待，不会取消已经提交给画布的真实生成任务。失败、跳过或拒绝返回原工作状态，不自动重新生成。该实现使用有界等待，不会在助手结束一轮后擅自开启新一轮；与画布内置运行时的后台事件续行机制不同。

## 维护边界

- 助手主程序不认识画布节点、NAS 账号或生成 Provider；新交互页面可复用上述三项通用宿主接口。
- 本插件动态读取画布工具清单，不复制节点 Schema。连接旧版服务时明确报缺少接口。
- 画布项目负责页面身份、项目版本、节点与素材语义、供应商许可和人工确认。
- 当前静态实现需要通过真实 Electron 页面验证嵌入登录、素材与 WebSocket、准星抓取、chip 历史重建及缩放后的视口裁剪。未运行这些验证不能视为已验收。
