# 插件 SDK

- [对话回合卡片](../../docs/PLUGIN-EMBEDDING.md#对话回合卡片)：`chat.turn` 的声明、历史恢复、按钮回调和定向刷新。
- [事件任务与用户回合交接](../../docs/PLUGIN-EMBEDDING.md#事件任务与用户回合交接)：`trackTask`、`notifyTasks`、`onTaskCheck`、`onTaskReported` 及完整生命周期示例。
- [公开类型与清单校验](src/index.ts) · [兼容性台账](../../docs/COMPATIBILITY.md)

## MCP 子代理执行器

`contributes.subagentExecutor` 让一个插件把完整的外部代理接入桌面宿主的子代理模型池。与 `contributes.providers` 不同，外部代理自己执行工具；宿主接收结果并呈现原生 `Task` 的执行记录，不把该模型提供给主聊天，也不再执行一次远端上报的工具调用。

## 声明与模型池

以下是 manifest 片段；`main`、入口、插件标识等仍按常规插件声明：

```json
{
  "permissions": ["mcp.server.local"],
  "contributes": {
    "settings": [{ "key": "selectedModels", "type": "string", "title": "子代理模型", "default": "[]", "scope": "plugin" }],
    "mcpServers": [{ "id": "runner", "transport": "stdio", "command": "node", "args": ["mcp-server.js"] }],
    "subagentExecutor": { "serverId": "runner", "modelsSetting": "selectedModels" }
  }
}
```

`serverId` 引用本插件声明的一个 MCP 服务，`modelsSetting` 引用本插件的字符串设置。插件面板将用户选中的模型存成 JSON 数组字符串，例如 `[{"id":"model-a","name":"示例模型"}]`。空数组表示不发布模型。宿主读取已启用且对项目生效的插件，构造 `mcp:<插件ID>/<模型ID>`。静态指定模型的子代理和动态 `Task.model` 都使用同一标识；不把账户名、凭据或目录编码进标识。旧式普通模型绑定不需要迁移。

执行器 MCP 服务专供宿主控制，不作为普通模型工具发布。若插件还要提供可公开调用的工具，应单独声明另一 MCP 服务。MCP 传输沿用现有的本地/远程服务权限和网络策略；本版桌面派单面向本地工作区。

## MCP 控制工具

每次调用返回标准 MCP `content: [{"type":"text","text":"…"}]`，其中 `text` 是一个 JSON 对象的序列化结果。MCP 调用本身出错可以返回 `isError`。运行开始后发生的业务错误通过 `poll` 报告。

| 工具 | 参数 | 行为与结果 |
| --- | --- | --- |
| `start` | `cwd`, `model`, `systemPrompt`, `task`, 可选 `thinkingLevel` | 尽快返回 `{runId, toolReportMultiplier?}`。正数系数表示本次执行按完成的工具数汇报，阈值为子代理汇报间隔乘系数后向上取整；省略则不按工具数汇报。 |
| `poll` | `runId`, `cursor` | 返回 `{events, cursor, status, result?, error?, errorCode?, usage?, canFallbackBeforeStart?}`。首次游标为 0；返回事件时游标必须推进，重读同一游标不应破坏其他调用。状态为 `running`、`completed`、`failed`、`stopped`。 |
| `guide` | `runId`, `instruction` | 把新指导送入同一运行，不新建任务。成功返回 JSON 对象，投递失败返回 MCP 错误。 |
| `stop` | `runId` | 请求终止实际工作。工具响应不等于进程已停止；`poll` 的终态用于结算。 |

外部模型可作为子代理的主模型或有序备选。只有执行器确认首调被拒、任务尚未执行时，才在 `failed` 终态返回 `canFallbackBeforeStart: true`。断线、超时或已经有执行活动时不要设置；旧执行器省略该字段不会触发自动重派。

`events` 中的文本项为 `{kind:"text",text}`（增量，不是累计全文）；工具项为 `{kind:"tool",id,name,status,args?,result?}`，状态为 `running`、`success` 或 `error`。一次工具调用从开始到结束使用同一 `id`；只发送可向用户展示的内容，不上传凭据或内部推理。宿主按任务归档，不接受 CLI 事件反向驱动宿主文件/终端工具。

`usage` 是本次执行在最后一页提供的已报告 token 合计：必需 `inputTokens`、`outputTokens`、`totalTokens`，可选 `cacheReadTokens`、`cacheWriteTokens`、`reasoningTokens`。没有可信回执时省略，不用窗口占用、工具次数或文本长度估算。宿主只在终态结算一次。按工具数汇报不会增加模型轮数，也不影响 token 统计。

## 登录态、故障与恢复边界

认证和账号选择由插件管理。插件可在 `start` 时解析执行账户，并将登录上下文绑定到 `runId`，之后的 `poll`、`guide`、`stop` 不得因默认账户变化而切换目标。明确的账号停用、需要登录与工具执行失败应保留不同原因。不要因 CLI 正常结束就掩盖服务报错，也不要用另一账号静默重放可能已经写文件的任务。

本版外部运行不提供宿主 `TaskResume` 或跨应用重启恢复。即使某个 CLI 自己支持恢复，也不代表宿主已持久化并验证它的会话 ID。

示例实现：[Antigravity CLI 子代理](../../plugins/antigravity-cli-subagent/README.md)。
