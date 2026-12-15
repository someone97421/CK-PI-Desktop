# 插件视图、会话引用、工具媒体与后台续行

截图、追加引用和追加附件统一使用已有的 `ui.view` 权限。宿主使用已加载插件的真实 ID，并检查插件在当前项目中是否启用。后台工具可调用，但传入的 `sessionId` 必须同时是工具关联的会话和桌面当前选中的本地会话。面板及停靠视图通过 `pluginBridge.invoke` 调用，远程 Web 面板不支持。后台插件可用 `pi.app.getCapabilities()` 检查 `viewCapture`、`composerInsertReferences` 和 `composerInsertAttachments`，特性标记不代表权限已经授予。

## 截图

- SDK `pi.views.capture(input)` 与面板 `pluginBridge.invoke("view.capture", input)` 使用同一个宿主入口。
- `PluginViewCaptureInput` 包含 `viewId: string`、`sessionId: string` 和可选的 `rect: { x: number; y: number; width: number; height: number }`。
- `PluginViewCaptureResult` 包含 `mimeType: "image/png"`、`data: string`（纯 Base64）及 PNG 的实际像素尺寸 `width: number`、`height: number`。
- 目标必须是调用插件已打开、正显示的工作面板视图。窗口隐藏或最小化、切换视图或会话时，调用可能被拒绝。截图使用已有的 `webContents.capturePage`，不会打开新视图，也不触碰浏览器分区和 Cookie。
- 矩形以插件顶层页面视口的左上角为原点，使用 CSS 像素，例如 `getBoundingClientRect()`。从 iframe 内部测量时，先换算到插件顶层视口。截图包含 iframe 已绘制的像素，宿主换算页面缩放并将裁剪范围与可见视口相交。省略 `rect` 会截取整个视口。

```js
const png = await pi.views.capture({ viewId: "board", sessionId });

const { x, y, width, height } = element.getBoundingClientRect();
const detail = await pluginBridge.invoke("view.capture", {
  viewId: "board", sessionId, rect: { x, y, width, height },
});
```

## 追加引用

SDK `pi.composer.insertReferences(input)` 和面板 `pluginBridge.invoke("composer.insertReferences", input)` 接收 `PluginInsertReferencesInput`，包含 `sessionId: string` 及 `references: PluginReferenceInput[]`。每条引用需要非空 `label`，可传字符串 `description`、`viewId`、`location` 和 JSON 对象 `data: Record<string, unknown>`。`data` 只支持 JSON 值。

调用异步返回 `PluginInsertReferencesResult`（`{ inserted: number }`）。宿主在当前会话可输入的草稿末尾按顺序追加，保留现有正文和附件。并发请求基于渲染器中的实时草稿依次追加。不需要输入事件或整稿替换所需的版本号。追加不会发送消息。会话切换、审批期间、输入法正在组字或草稿不可用时会拒绝。

```js
const input = {
  sessionId,
  references: [{
    label: "设计草图",
    description: "评审时标出的范围",
    data: { itemId: "sample-42" },
    viewId: "board",
    location: "sample-42",
  }],
};

const { inserted } = await pi.composer.insertReferences(input);
// 在面板中调用同一功能
await pluginBridge.invoke("composer.insertReferences", input);
```

## 追加附件

SDK `pi.composer.insertAttachments(input)` 和面板 `pluginBridge.invoke("composer.insertAttachments", input)` 接收 `PluginInsertAttachmentsInput`，包含 `sessionId: string` 及 `attachments: PluginComposerAttachmentInput[]`。每项附件包含非空 `mimeType: string`、纯 Base64 编码的 `data: string`（与 `PluginViewCaptureResult.data` 格式一致），以及可选文件名 `name?: string`。

调用异步返回 `PluginInsertAttachmentsResult`（`{ inserted: number }`）。宿主复用剪贴板粘贴的暂存边界，将文件内容写入当前会话临时目录 `scratch/<sessionId>/pasted/`（自动清洗文件名并加唯一前缀，执行与剪贴板一致的单次数量与体积上限；SVG 归类为普通文件，其余常见图片归类为图片附件），并在当前会话可输入的草稿末尾按顺序追加内联附件芯片，保留现有正文、引用与已有附件，不抢占焦点也不自动发送消息。

```js
// 组合使用：截取视图并作为图片附件加入当前会话草稿
const shot = await pluginBridge.invoke("view.capture", {
  viewId: "board", sessionId, rect: { x, y, width, height },
});
const { inserted } = await pluginBridge.invoke("composer.insertAttachments", {
  sessionId,
  attachments: [{ name: "视图截图.png", mimeType: shot.mimeType, data: shot.data }],
});

// 后台插件中调用同一功能（支持任意图片或文件）
await pi.composer.insertAttachments({
  sessionId,
  attachments: [{ name: "report.json", mimeType: "application/json", data: base64Payload }],
});
```

## 错误码

一般错误包括 `PERMISSION_DENIED`（权限或项目范围）、`INVALID_ARGUMENT`（参数不合法、Base64 无效或超过附件数量/体积限制）、`SESSION_CHANGED`（会话不再匹配或暂存期间切换了会话）及 `UNSUPPORTED`（宿主或调用面不支持）。截图还会返回 `VIEW_NOT_VISIBLE` 或 `CAPTURE_FAILED`。追加引用或附件可能返回 `COMPOSER_UNAVAILABLE` 或 `COMPOSER_TIMEOUT`。收到超时后请先看草稿再决定是否重试，回复有可能比写入晚到。

## 持久化格式

引用随用户消息持久化为三行纯文本。宿主写入头部 `pluginId`，中间一行 JSON 必须有 `version: 1` 和 `label`，可选字段与插入输入相同。SDK 导出 `PluginReference`、`serializePluginReference(pluginId, input)` 和 `pluginReferenceSpans(text)`，后者返回原文的 UTF-16 起止偏移。

```text
[插件引用:example.design]
{"version":1,"label":"设计草图","description":"评审时标出的范围","data":{"itemId":"sample-42"},"viewId":"board","location":"sample-42"}
[/插件引用]
```

历史和编辑界面可把有效引用还原成引用块。点击历史引用时，宿主只使用当前会话与 `pluginId`、`viewId`、`location` 打开插件自己的工作面板。省略 `viewId` 时，只在该插件恰有一个可用工作面板视图时跳转。插件卸载、视图不支持或在远程页面查看时，仍保留标签和说明。`data` 是消息正文中的普通数据，宿主不会调用其中的内容，也不会把它传给视图。`location` 通过已有视图定位机制传递，请用插件自己的位置标识。

旧宿主可将该格式显示为原文。现有浏览器引用格式沿用原有读写路径。无需更改数据库 schema 或协议版本。

## 引用触发工具预激活

为减少带插件引用消息开局反复调用 `ToolSearch` 的额外轮次，宿主在发送首轮模型请求与中途引导（steering）前，会自动解析正文中的有效 v1 `[插件引用:<pluginId>]` 块并预激活对应插件工具（实现位于 `packages/agent-runtime/src/deferred-tool-activation.ts`）：

- **显式核心集（推荐大型插件）**：插件在 `pi.agent.registerTool` 或 `manifest.contributes.agentTools` 中为高频入口工具声明 `activateOnReference: true`。消息引用该插件时，宿主仅预激活这批显式标记的工具，避免将整个插件的大体量 Schema 全量注入首轮上下文。
- **小插件默认策略**：未声明任何 `activateOnReference` 且可用工具总数 ≤ 8 的插件，在被引用时自动激活其全部可用工具；工具数超过 8 且未标记核心集的插件保持按需激活。
- **安全与门控**：仅解析符合持久化格式（`version: 1` 且含非空 `label`）的引用块，格式无效的文本块不触发激活；所有预激活仍受当前会话工作模式（Agent/Plan/Goal）及项目启用范围约束，不绕过任何权限审批。
- **按需批量检索**：未预激活的工具仍通过 `ToolSearch` 发现；`ToolSearch` 支持空格/逗号分隔的多工具批量查询与前导 `+` 前缀，并按词优先匹配最精准工具名，防止单一宽泛前缀挤占结果配额。

## 对话回合卡片

`chat.turn` 是本地对话的通用插槽，不依赖右侧工作面板。需要 `ui.view` 和 `agent.tool.register`。宿主用本轮实际出现的插件工具全名匹配贡献者，在助手回复末尾、折叠工具区外渲染；未调用本插件的轮次不向它请求内容。远程、只读或没有持久轮次 ID 的记录不挂载。独立的 `subagent.supervision` 仍使用原有权限和上下文。

```json
{
  "permissions": ["ui.view", "agent.tool.register"],
  "contributes": { "inlineViews": [{ "id": "jobs", "slot": "chat.turn" }] }
}
```

工具执行时用 `ctx.sessionId`、`ctx.turnId` 建立与业务记录的映射。插件负责持久化自己的映射和重连；宿主只向本插件的 `onPanelInvoke` 发送 `viewId`、`context: {sessionId, turnId, locale}`，点击时另带 `action`。不转发聊天正文、工具参数或返回值。使用插件自己的项目和连接归属复核操作，不把凭据放入操作标识。声明式卡片不是模型工具，敏感操作只响应人工动作。

```js
// 示例：jobs 是插件按会话、轮次索引的业务存储。
exports.onPanelInvoke = async (channel, { viewId, context, action }) => {
  if (viewId !== 'jobs' || !['inline.render', 'inline.action'].includes(channel)) return null;
  const job = await jobs.get(context.sessionId, context.turnId);
  if (!job) return null;
  if (channel === 'inline.action' && action === 'open') await job.open();
  return { kind: 'row', children: [
    { kind: 'text', text: job.status },
    { kind: 'action', text: '查看', action: 'open' }
  ] };
};
```

`inline.render` 要可重复、无业务写入。两种调用均返回 [PluginInlineNode](../packages/plugin-sdk/src/index.ts) 或 `null`；支持行列、列表、文本、折叠区、按钮，不执行 HTML。动作期间宿主禁用按钮并在结束后重新读取；业务端仍需校验版本并保证幂等。状态变化调用 `await pi.ui.refreshInlineView?.({sessionId, turnId})`，省略 `turnId` 刷新该会话本插件全部已挂载卡片。刷新不启动模型。能力标记 `chatTurnInlineViews`；不认识新插槽的旧宿主可能在加载清单前拒绝它，兼容包应省略该贡献，不能只在 `onLoad` 判断。

## 工具媒体与后台续行

以下接口使用已有的 `agent.tool.register` 权限，不依赖面板。通过 `pi.app.getCapabilities()` 检查可选能力，旧宿主缺少标记时保持原有工具返回和等待方式。

- `pluginToolAudio`：工具可返回 `{ text, images?, audio?: { mimeType: "audio/mpeg", data } }`，其中 `data` 为纯 Base64。MCP 内容数组也支持一条 `type: "audio"`。模型不支持、音频无效或超限时以文字说明，保留其他内容。历史回放不重复附带音轨，未明确启用文件托管时不走公网托管。
- `pluginContactSheet`：`await pi.agent.contactSheet(images)` 接收 1–6 张 `{ mimeType, data }` 缩略图，返回带编号的 PNG，编号从 1 开始。合成失败时由调用者决定如何展示单图。
- `pluginTaskContinuation`：导出 `onTaskCheck` 的插件在允许续行的本地 Agent 工具调用中可用 `await context.trackTask?.(key)`。只有返回 `true` 才表示已登记。同一会话、插件、工作键去重。键仅用稳定 ID，不放媒体、凭据、用户输入或回报正文。

宿主按会话和插件调用 `onTaskCheck({ sessionId, keys, canReport })`，返回 `{ completed: string[], report?: { text, images?, audio? } }`。未结束的键不列入 `completed`。忙碌时 `canReport=false`，只维护心跳，待汇报的键留到下次。无 `report` 的完成键直接移除。`pi.agent.stopTasks(sessionId)` 撤销本插件在指定会话的跟进，不取消外部服务任务。

宿主只持久化会话与轮次归属、最近用户消息时间、项目、权限、插件 ID、工作键和可选模式。无模式的旧键仍按 5 秒检查，下一条用户消息清理。停止、会话删除、插件禁用或卸载会清理跟进。宿主在会话锁内复核归属与权限；已经领取的回报不会因传输错误重放。回报不是用户消息，不修改用户正文和附件，不启动 Goal；正文只在本轮有效，媒体只进入首次模型请求。

### 事件任务与用户回合交接

`pluginTaskEvents` 表示支持事件模式。插件在工具执行期间通过 `ctx.trackTask(key, {mode: 'event'})` 登记，确认返回 `true` 后即可结束工具调用。插件订阅自己的事件源，在完成或需要核对时调用 `pi.agent.notifyTasks(sessionId)`，它只通知检查，不能直接传入模型消息、任务内容或指定其他插件。为恢复漏送和领取前的检查失败，宿主每 60 秒对尚未领取的事件任务分组补查一次，不重放已领取的回合。会话运行或手动压缩期间合并通知，空闲时处理。中途插话落盘后保留在途事件任务，不按新回合交接。只更新进度用 `refreshInlineView`，已知归属时传入 `turnId`，避免刷新全部历史卡片。

`onTaskCheck` 在原参数上增加可选 `reason`。每次只处理同一插件、会话、模式的 `keys`，未完成键不要列入 `completed`。

| `reason` | 调用时机 | 插件应做什么 |
| --- | --- | --- |
| `poll` 或旧宿主未传 | 旧式定时检查 | 保持原契约，忙时不回报。 |
| `event` | 初次登记后空闲、收到通知或排队事件出队 | 从业务记录核实结果，不能仅凭事件宣告成功。 |
| `restore` | 宿主恢复或插件重新加载 | 恢复外部订阅并补查当前状态，不创建新任务。 |
| `user-turn` | 本地 Agent 接受新用户命令、发出首个模型请求前 | 只对上一轮留下的事件键交接，结果随新命令合并；尚在执行的键继续保留。中途引导、工具续调和自动反馈不是新回合。 |

没有上轮事件任务时不会调用交接钩子。它不是全局消息监听，不能读取用户新命令。返回 `completed` 而不返回 `report` 即静默结束；报告应合并同批结果。

只有事件模式提供成功回执。携带报告的轮次正常结束后，宿主调用可选的 `onTaskReported({sessionId, keys})`，其中 `keys` 是该批报告对应的已完成工作键。插件应按会话和工作键幂等确认业务结果。这是轮次完成通知，不是模型内容质量证明。旧式轮询、中止、失败或静默移除不发送回执；进程退出也可能丢失回执，外部资源仍以业务记录为准。

```js
// 在工具执行时调用。返回 false 时，向调用方说明未登记自动跟进。
async function trackJob(ctx, job) {
  const { sessionId } = ctx;
  if (!sessionId || !ctx.trackTask) return false;
  const caps = await pi.app.getCapabilities();
  if (!caps.pluginTaskEvents) return ctx.trackTask(job.id);
  if (!await ctx.trackTask(job.id, { mode: 'event' })) return false;
  await jobs.subscribe(sessionId, job.id, () => pi.agent.notifyTasks(sessionId));
  return true;
}

// 在插件模块导出；restore 时用同一工作键恢复订阅。
exports.onTaskCheck = async ({ sessionId, keys, canReport, reason }) => {
  if (reason === 'restore') await jobs.restore(sessionId, keys, () => pi.agent.notifyTasks(sessionId));
  if (!canReport) return { completed: [] };
  const done = await jobs.finished(sessionId, keys);
  return { completed: done.map(job => job.id),
    ...(done.length ? { report: { text: JSON.stringify(done.map(job => job.summary)) } } : {}) };
};
exports.onTaskReported = ({ sessionId, keys }) => jobs.acknowledge(sessionId, keys);
```

宿主不认识业务状态。接入实例：[画布插件](../plugins/canvas-bridge/README.md)。接口迭代同时更新 SDK 类型、能力标记、子进程转发、宿主实现和本页；相关断言见 [内嵌视图](../apps/desktop/test/plugin-inline-view.test.mjs) 与 [任务生命周期](../apps/desktop/test/plugin-tasks.test.mjs)。
