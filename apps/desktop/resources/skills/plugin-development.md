---
name: this-is-a-agent plugin development
description: 创建、校验、打包或调试 this-is-a-agent 插件或会话专家（Session Expert）时使用。
---

日常配置 MCP 或 Skill 直接使用本会话配置参考，无需开发插件。开发插件时使用
`PluginScaffold`、`PluginCheck`、`PluginPack`；清单校验、安装和运行分别验证。

## Development loop

1. `PluginScaffold` — create a plugin from a template. It writes the directory and loads the
   plugin immediately, so it is live before you edit anything.
2. Edit the source. A plugin loaded from a directory hot-reloads on save: no re-picking the
   folder, no restart. Widening `permissions` — or widening a file scope in `manifest.fs` —
   is the one exception: that needs an explicit re-load, because hot reload must never grant
   reach the user did not approve.
3. `PluginCheck` — validate the plugin. Fix every error; treat warnings as review notes.
4. `PluginPack` — produce `dist/<id>-<version>.piplug`, installable from the plugins page.

Templates: `panel-basic` (a webview panel), `agent-tool-basic` (a tool the agent can call),
`skill-pack` (instruction documents only), `full-demo` (all three plus a setting).

## manifest.json

```json
{
  "schemaVersion": 1,
  "id": "local.my-plugin",
  "name": "My Plugin",
  "version": "0.1.0",
  "main": "main.js",
  "permissions": ["ui.panel"],
  "ui": { "panel": "renderer/index.html" },
  "contributes": {
    "commands": [{ "id": "my-plugin.hello", "title": "Say hello" }]
  }
}
```

`schemaVersion`, `id`, `name`, `version` and `main` are required. `id` must match
`[a-zA-Z0-9][a-zA-Z0-9._-]*`; prefix personal plugins with `local.`. Every path is relative to
the plugin directory and may not escape it.

## Entry point

`main.js` is directly executable JavaScript, evaluated in a dedicated process with no access
to the host's environment variables. The host injects a global `pi` object. Export lifecycle
hooks without arguments:

```js
async function onLoad() {
  await pi.commands.register({
    id: "my-plugin.hello",
    title: "Say hello",
    run: async () => {
      await pi.ui.showToast("Hello from my plugin");
    },
  });
}

async function onUnload() {
  await pi.commands.unregister("my-plugin.hello");
}

module.exports = { onLoad, onUnload };
```

普通插件加载（含 `onLoad`）预算 15 秒，普通工具执行预算 110 秒；加载异常会回滚。
按实际声明导出相应钩子，普通入口、渲染器和专家模块的接口不同。

## Panel UI

this-is-a-agent hosts every panel in a frameless window. The host reserves exactly a
transparent 46px drag band and renders only a minimal fixed capsule in the
top-right with minimize, maximize/restore, and close controls. The panel title,
toolbar, background, and every other visible surface belong to the plugin.
Normal-flow content is offset automatically, so do not add another 46px top
padding. The drag band is not clickable outside the capsule; development
panels show a reminder for this constraint.

For `position: fixed` or `position: sticky` top UI, use the host variable rather
than `top: 0`:

```css
.panel-toolbar {
  position: sticky;
  top: var(--pi-plugin-titlebar-height, 46px);
  -webkit-app-region: drag;
}

.panel-toolbar button {
  -webkit-app-region: no-drag;
}
```

Account for the same 46px value in viewport-height calculations:
`height: calc(100dvh - var(--pi-plugin-titlebar-height, 46px))`.

面板使用 `window.pluginBridge`，不是全局 `pi`。通过 `window.pluginBridge.invoke(channel, payload)`
调用 `plugin.getSettings`、`workspace.get`、`fs.readText`、`net.fetch` 等宿主频道。
宿主未处理的自定义频道转给本插件普通入口的 `onPanelInvoke(channel, payload)`，不是任意 Electron IPC。

A panel opened with `"shape": "widget"` is a transparent floating surface with no drag band
and no window controls. Its page may drive its own window through
`pluginBridge.widget.invoke(action, payload)` with `getState`, `setBounds`, `setIgnoreMouse`,
`setAlwaysOnTop`, `open({ id, query })` and `close({ id })`. `open` mints another window on
the same plugin entry page (the `id` names it, a repeat shows the existing window) and the
host refuses URLs, other plugins' windows, and the reserved id `panel` — the id
`widget.getState()` reports for the plugin's primary surface. Coordinates are DIP, sizes are
floored at 120 and kept on a display, and `widget:opened` / `widget:closed` events arrive
through `pluginBridge.on`. Mark `document.documentElement` (or `body`) with
`data-pi-plugin-no-drag` to disable the host's native drag regions and keep every pointer
event; handling `contextmenu` with `preventDefault()` likewise keeps the host's widget menu
out of the way.

## Renderer slots

插件在宿主窗口内绘制界面时，在 manifest 声明 `renderer` ES 模块入口及
`renderer.extension` 权限。渲染器导出的 `onLoad` 接收 `pi` 参数，通过
`pi.slots.register({ slot, component })` 注册 React 组件；React 使用宿主
import map，组件属性只承载数据，宿主 API 由模块保存的 `pi` 提供。

可用插槽为 `composerControl`、`composerTrigger`、`userAction`、
`assistantAction`、`entryExtra`、`toolCard` 和 `blockRenderer`。
自定义浮层使用 `pi.ui.openLayer()`，样式使用 `pi.ui.injectStyle()`，
宿主操作使用 `pi.dispatch()`；注册返回的 disposer 用于卸载清理。

manifest 的 `rendererActions` 声明允许派发的操作（最多 16 项），
`rendererCallMethods` 声明 `plugin.call` 可调用的方法（最多 32 项）。
该模块与宿主共用 document，不是隔离沙箱。准确类型与参数见
`packages/plugin-sdk/src/renderer.ts`，完整示例见 `examples/plugins/ui-slots-lab`。

## Permissions

Every permission is declared in the manifest and granted at install time; an undeclared call
fails at runtime. Ask for the least you need — the plugins page shows the risk tier to the
user.

- High risk: `net.fetch`, `fs.write`, `fs.delete`, `agent.prompt.inject`,
  `agent.tool.register`, `agent.expert`, `agent.modelContext`, `agent.complete`, `renderer.extension`, `session.read`,
  `mcp.server.local`, `mcp.server.remote`
- Medium: `fs.read`, `clipboard.read`, `clipboard.write`, `shell.openExternal`,
  `background.service`, `bus.publish`, `bus.subscribe`, `models.list`, `usage.read`
- Low: `ui.panel`, `ui.theme`, `notify` (Toast and best-effort native notifications)

### File and network range

Two permissions carry a declared range as well as a name, because a switch cannot say "read
broadly but leak nothing". `manifest.fs` says which paths each file mode may touch and
`manifest.net.domains` lists the hostnames the plugin may reach:

```json
{
  "permissions": ["fs.read", "fs.write", "fs.delete", "net.fetch"],
  "fs": {
    "read": { "scope": ["**/*"] },
    "write": { "scope": ["out/**"] },
    "delete": { "own": true }
  },
  "net": { "domains": ["api.example.com", "*.githubusercontent.com"] }
}
```

- Globs are relative to the root: `*` covers one segment, `**` crosses separators. `fs.read`
  may ask for the whole tree; `fs.write` and `fs.delete` may not — a whole-tree pattern fails
  manifest validation.
- An absent or empty declaration grants nothing. A file access outside the scope reaches the
  user as a native confirmation (allow once / allow this session / deny); an empty
  `net.domains` means no egress at all, whatever `net.fetch` says.
- Credentials are refused whatever the manifest says: `.env*`, `.ssh/`, `.aws/`, `.git/`,
  `*.pem`, and the app's own data directory. Symlinks are resolved first, so a link out of the
  workspace does not get through.
- `"delete": { "own": true }` reaches the files this plugin wrote and nothing else — the usual
  right answer for cleaning up your own output. Deletes are never recursive, go to the
  operating-system trash, and are rate-braked at 50 per minute.
- `"root": "userSelected"` needs no scope: `pi.fs.requestDirectory()` asks the user to pick a
  directory, the handle is memory-only, and it dies with the plugin process.
- Large-file plugins should use `fs.stat` and bounded `fs.readRange` instead of raw `node:fs`.
  Panel plugins may call `pluginBridge.getDroppedFilePath(file)` and then
  `fs.registerDropped` to obtain a one-file, session-only read grant for a real drop.

The pre-scope names (`fs.read.workspace` and friends) still load, but the host downgrades
them — `fs.write.workspace` ends up able to write nothing until the manifest says where.

`pi.ui.notify` shows an in-app Toast. A plugin may call
`pi.ui.getNotificationPermission()`, then
`pi.ui.requestNotificationPermission()`, and finally
`pi.ui.showNativeNotification({ title, body })` for OS-level delivery. The
permission result is best-effort (`granted`, `denied`, `unknown`, or
`unsupported`) because Electron has no cross-platform read-only native
notification permission query. Native plugin notifications do not enter the
durable task notification inbox. Clicking a delivered notification restores and
focuses the main window but does not activate a session.

宿主 API 以 `packages/plugin-sdk/src/index.ts` 的 `PluginHostApi` 为准，示例并非完整清单。
普通工具使用 `agent.tool.register` 和 `pi.agent.registerTool`；技能、主题、MCP 和会话专家由清单声明。

Prefer these host APIs over raw Node file or network APIs. The permission gateway covers the
host API surface; the separate Node plugin process is not yet an operating-system capability
sandbox, so only load code from a trusted source.

## Declarative contributions

插件向模型提供上下文时声明 `agent.modelContext`：动态上下文用 `contributes.modelContext: true`
和 `onModelContext`；会话冻结上下文用 `contributes.sessionContext: true` 和 `onSessionContext`
（首次生成或压缩后更新），不等于跨会话记忆。

普通 MCP 在 `contributes.mcpServers` 声明；仅供外部子代理的执行器另设
`contributes.subagentExecutor: { serverId, modelsSetting }`，指向对应服务和模型选择设置。
该服务保留连接，但不向主代理公开普通工具。仅供专家的 MCP 在专家版本内声明。

For host-rendered local session context, declare `ui.contextCards` and
`contributes.contextCards: [{ id, title, previewCount?, order?, onAction? }]`.
Export `onContextCardItems({ id, sessionId, locale })` from the ordinary main
module; return at most 100 plain rows `{ id, title, detail?, status?, onSelect? }`
(64 KiB total). Export `onContextCardAction({ id, sessionId, action, itemId?, locale })`
for optional clicks. Action tokens are messages only to this plugin, not host
commands. Use neither a panel nor a renderer entry for this surface.

A file listed in `contributes.skills` is indexed for the Agent's `Skill` tool, so it needs
`agent.prompt.inject`. Without that permission the file is simply ignored. Give each skill
`name` and `description` front matter — the description is what tells the model when to load
it:

```markdown
---
name: Release notes
description: the user asks for release notes or a changelog entry
---

Write one line per user-visible change, imperative mood, newest first.
```

The prompt receives only a bounded catalog; a selected body is read on demand. A plugin may
contribute 32 skills, each at most 128 KiB, with descriptions capped at 240 characters. Keep
them short and specific; a skill that always applies wastes context.

Themes need `ui.theme`; local and remote MCP servers need `mcp.server.local` and
`mcp.server.remote` respectively. A resident service must be declared in
`contributes.services`, granted `background.service`, and registered with `pi.services`.
Bus publish topics and subscribe patterns must be declared under `contributes.bus` and use
their matching permissions. Never put secrets in theme CSS, manifests, MCP literal values, or
bus payloads.

## 会话专家（Session Experts）

特定会话需要专属指令、私有能力或交付前检查时，用专家而非全局提示词注入。
按需操作指南用 Skill，独立委派用子代理。一个插件可提供多个专家。

最小示例：保留普通插件 `main.js`（可仅导出 `module.exports = {};`），把专属指令写入
`prompt.md`。纯提示词专家不需要另写专家模块。

```json
{
  "schemaVersion": 1,
  "id": "local.my-expert",
  "name": "我的专家",
  "version": "1.0.0",
  "main": "main.js",
  "permissions": ["agent.expert"],
  "contributes": {
    "experts": [{
      "id": "reviewer",
      "label": "代码评审",
      "description": "提供专项代码评审指导",
      "latest": "1.0.0",
      "versions": {
        "1.0.0": {
          "promptFile": "prompt.md",
          "baseModes": { "allowed": ["agent", "ptc"], "preferred": "agent" }
        }
      }
    }]
  }
}
```

在 `versions` 的对应版本下按需配置：

- `baseModes` 只指定基础模式；Plan 和 Goal 是任务，不是基础模式。
- `entry` 指向默认导出 `ExpertModule` 对象的模块，可实现 `onActivate`、`onDeactivate`、`tools`、`checks`。用 `ctx.state` 持久化会话隔离状态，不依赖进程内存。
- `privateTools`、`privateMcpServers`、`skills` 声明私有能力，`roles` 按角色分配 `tools`、`mcp`、`skills`，不要全局注册。`subagents` 配置全局继承和专家本地子代理。
- `checks` 声明检查及 `appliesTo`（`delivery`、`planDraft`、`goalStage`），模块的 `checks` 按检查 ID 实现处理函数。返回 `action`：`accept` 通过，`revise` 附 `message` 在本轮修正，`requestConfirmation` 附 `confirmation` 请求用户决定，`blocked` 附 `reason` 阻止交付。只对可验证的要求强制检查，提供真实证据和明确反馈。

保持专家 ID 稳定，`latest` 指向已声明版本，兼顾已绑定会话的旧版本。首次发送后绑定锁定，
用新会话验证激活、角色隔离和检查行为。宿主源码可用时，核对 `packages/plugin-sdk/src/experts.ts`
及 `experts-validation.ts`；`examples/plugins/expert-rust-auditor` 仅参考结构，不照搬演示逻辑。

## Packaging

A `.piplug` is a **store-only (uncompressed) zip** — the installer rejects deflated entries.
Always produce one with `PluginPack`, never with `zip` or `tar`. `.git`, `node_modules` and
`dist` are excluded automatically; the package must stay under 2000 files and 50 MB, and may
not contain symlinks.
