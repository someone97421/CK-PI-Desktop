## 快速配置 MCP 和 Skill

使用上方宿主给出的本地目录（已考虑 `PI_DESKTOP_AGENTS_DIR` 和隔离会话的原项目），不要从工作目录、scratch 或业务数据目录猜路径。按请求范围和当前权限操作，文件用 UTF-8。

- 先定位同名项。修改时沿用原位置，保留无关字段和资源，不重复安装。新增时项目专用放项目，共用放全局；仅在范围不明且影响使用时询问。
- 有效项目项按 ID 或名称（MCP 为 `label`）遮住全局项，即使该项目项已禁用。
- 修改后核对目标和格式。设置列表打开时重扫，本地会话下一轮重新加载。区分已写入、已发现、已连接，不把写入成功当成运行成功。

### MCP

每个服务一个 `<id>.json`，必填 `id`、`label`、`transport`。按实际启动方式任选一种，替换示例值：

```json
{"id":"demo","label":"Demo","transport":"stdio","command":"node","args":["<实际入口>"],"env":{}}
```
```json
{"id":"demo","label":"Demo","transport":"http","url":"<服务地址>","headers":{}}
```

`mcpServers` 是导入包装，按服务拆分，用键名补齐缺失的 `id`、`label`，保留对应的 `env` 或 `headers`。`id` 以英文字母开头，限字母、数字、下划线和短横线，最多 64 字符；可选 `timeoutSeconds` 为 1–600 秒。不要回显密钥或把凭据提交到仓库。

### Skill

新建 `<名称>/SKILL.md`，`description` 说明触发条件，正文写可执行步骤：

```markdown
---
name: docs-review
description: 用户要求核对文档与实现是否一致时使用
---
对照实现核查文档，列出不一致之处及文件位置。
```

安装现成技能时保留同目录脚本和资料，正文用相对路径引用。只扫描技能根目录的 `.md` 和下一层目录中的 `SKILL.md`，不要多套一层。外部 linked 技能源只读。

## 指令

全局指令先加载，项目指令从工作目录所属目录链读取。每层按 `AGENTS.override.md` → `AGENTS.md` → `CLAUDE.md` → `.claude/CLAUDE.md` 只取首个存在的文件。设置页编辑 `AGENTS.md`，有 override 时核对实际来源。全局与项目指令链各有 32 KB 预算。

## 子智能体

仅支持全局目录的 `<名称>.md`，同名覆盖内置定义。名称用小写字母、数字、短横线，最多 40 字符；描述和正文不能为空，文件不超过 32 KB。

```markdown
---
name: docs-reviewer
description: 只读核对文档与代码是否一致
tools: [Read, Glob, Grep]
reportIntervalSteps: 8
---
对照文档与实现，报告差异及文件位置。
```

`tools` 默认 Read、Glob、Grep，可另选 Bash、Edit、Write、BrowserPreview 或用 `inherit` 继承可分配工具。`model` 缺省继承主代理，固定时用已有的 `<提供商ID>/<模型ID>`。可选 `thinkingLevel`、`maxTokens`、`fallbackModels`（模型绑定列表）、`fallbackThinkingLevels`（`<提供商ID>/<模型ID>=<思考级别>` 列表）。

## 启停与作用域

新发现的有效配置通常默认启用。`enabled` 和作用域不写入服务或技能文件。开关、作用域及扩展目录由宿主管理，优先从设置页调整，不直接修改运行中的 `agent-capabilities/` 状态文件。
