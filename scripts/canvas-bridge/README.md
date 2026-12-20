# ThisIsACanvas 画布插件 · 安装到当前客户端

把完整 ZIP 交给本机 Antigravity 或 Codex，附一句：「解压并按 README.md 把画布插件安装到你自己，确认已启用。」无需 PI-Desktop、源码仓库、npm install 或画布账号。安装仅适用于能访问本机文件并运行命令的客户端；云端执行不会安装到本机。

## 安装

完整解压到新目录，在 `install.cjs` 所在目录，按当前客户端执行对应的一条命令。需要 Node.js 22+ 和相应的 `agy` 或 `codex` CLI 可从 PATH 启动。

| 当前客户端 | 安装命令 |
| --- | --- |
| Antigravity | `node install.cjs antigravity` |
| Codex | `node install.cjs codex` |

脚本调用当前用户的官方插件安装命令并检查启用状态。Antigravity 直接安装插件目录；Codex 使用 `~/.canvas-bridge/marketplace` 保存独立的本地市场。安装成功后可删除 ZIP 和临时解压目录，不要删除 Codex 的市场目录。无需更改其他插件，也无需编辑全局 MCP 配置。

## 首次使用

重载客户端，在新对话中说「打开画布」。Codex 用内置或本机浏览器打开 `canvas_open` 返回的当前链接，不在对话中内嵌画布。Antigravity 也可使用侧栏。在面板中填写正在运行的 ThisIsACanvas 地址，NAS 用户展开账号栏。不需要向对话提供密码或 Key。「记住连接」会在 `~/.canvas-bridge/` 明文保存连接凭据，可取消勾选。

打开一个项目并选中节点，试试「查看我当前选中的节点，只读，不要修改或生成」。首次连接后若工具列表没有更新，记住连接后重载插件。实际生成需要在画布内人工确认。
