# Fork 定制边界与上游同步指南

本文档记录 `someone97421/CK-PI-Desktop` 的产品身份、隔离边界、构建产物规则、上游同步保留项及固定同步流程。日常开发无需全量背诵；涉及品牌/构建/发布、局域网远控插件、跨版本兼容或上游同步时，按需查阅对应章节。

---

## 1. 产品身份与隔离边界

不可把品牌替换扩散到数据格式或兼容协议。

### 名称、图标与安装
- 中文名：**这是一个助手**；英文名及可执行程序名：**this-is-a-agent**；身份配置源：`app-branding.json`；独立应用 ID：`com.someone97421.this-is-a-agent`（开发版加 `.dev` 后缀）。
- 根目录 `ico.png` 是唯一图标源，用 `python scripts/make-icon.py` 派生各平台图标和界面品牌图，不独立修改派生图片。
- 安装包、卸载项、快捷方式、macOS bundle、Linux 包及 `build.extraMetadata.name` 使用本 fork 身份；Windows 便携版固定为单文件 EXE。
- 软件更新与反馈只指向 `someone97421/CK-PI-Desktop`；不盲目替换插件市场或第三方资源地址。
- 界面只维护简体中文（`zh-CN`）和 English（`en`）及跟随系统选项；同步上游时不恢复其他语言（旧配置中文变体回退简中，其余回退 English）。
- `kill-dev.cmd` 只能结束当前工作区的开发进程及其子进程，不得按全局端口、`*host-core*` 或原版程序名批量结束。

### 共用业务数据与兼容边界
- 默认业务目录 `~/.pi-desktop`，与原版共用对话、项目、配置、凭据、插件状态及业务日志；卸载程序不得删除。
- 数据存储采用上游冷迁移主路径（设置选空目录 → 正常关闭后下次启动前复制校验 → 切换到 `data/` 与 `browser/`，保留原目录），fork 补充旧配置兼容、目录互斥、TaskResume 快照与当前轮引导回执。
- 保留 `PI_DESKTOP_DATA_DIR` 启动覆盖；存储指针为系统应用数据目录下 `this-is-a-agent/storage-location.json`（缺失时兼容读取旧 `data-directory.json`）。保留数据库文件名、插件 ID、`@pi-desktop/*` 包名和 Rust host 二进制名。
- 应用日期版本与数据库版本独立。当前 **schema 46 / protocol 11**、转录格式 2，升级链路沿用上游迁移并每步备份（兼容细节见 `docs/COMPATIBILITY.md`）。
- 内置插件资产跟随各自安装包，业务目录只共用插件状态/设置。

### 独立缓存与单实例互斥
- Electron `userData` 使用系统应用数据目录下 `this-is-a-agent`（Chromium 数据在 `chromium/` 子目录）。
- 同一真实业务目录只允许一个桌面进程启动，互斥必须在 Logger、outbox、数据库和插件启动前完成。
- **有意保留的互操作边界**：默认业务目录取得 Electron 单实例锁时，临时沿用原版 `PI-Desktop` 名称与 profile 路径，取锁后恢复本 fork 名称与独立缓存路径；不要改成仅按新 appId 加锁。自定义目录按归一化真实路径生成锁键。

### 日期版本、构建与发布
- 按北京时间 `Asia/Shanghai` 构建开始时间计版：用户可见 `YYYYMMDD-HHMMSS`，内部 SemVer `YYMM.DDHH.MMSS`（去前导零，Windows 数字版本末尾补 `.0`，支持 2000–2099）。
- `scripts/prepare-build.mjs` 同步各包/Cargo 版本及共享常量；`packages/shared/src/app-build.ts` 为生成文件，禁止手工修改。
- 正式构建、开发启动、打包统一走 `scripts/build.mjs`；同一次多平台构建通过 `THIS_IS_A_AGENT_BUILD_TIME` 复用同一 ISO 时间。构建产生的版本文件改动不要自动提交。
- macOS 本机与 Actions 的两种架构使用同一张 `CK PI Desktop Code Signing` 自签证书，签名钩子按公开指纹选取，缺失时不回退到临时签名。换构建机需从原钥匙串导出并导入同一份含私钥的 P12；Actions 使用仓库 Secrets `MAC_SIGNING_P12`（Base64）和 `MAC_SIGNING_PASSWORD`。不要重新生成同名证书，变更签名身份会影响已有系统授权。自签不等于 Apple 公证。
- 应用内更新记录用 `fork-changelog.ts`；GitHub Release 正文以 `docs/RELEASE-NOTES.md` 为主（以当前 GitHub latest 正式发布标签到本次提交的累计实际变更为区间，中间预发布不改基线）。发布标签用内部 SemVer（如 `v2609.1622.3045`），且须附带 `latest*.yml` 与安装文件。

---

## 2. 构建产物保留

- 插件和主程序产物目录只保留最近一次成功构建的产物；新版成功后自动清理历史包/旧批次，失败时保留上一份成功产物。
- 主程序同一次构建的安装包、便携版、解包目录、更新描述文件和 blockmap 作为整套批次保留（`scripts/build.mjs` 在输出根目录下建独立批次目录，`THIS_IS_A_AGENT_OUTPUT_DIR` 同样遵守），不得误删无关文件。
- 插件 `dist/` 只保留本次 `.piplug`；`.build/` 只保留最近一次成功的 `plugin-*` 及共用工具。已跟踪的历史插件包随新版一起提交删除。

---

## 3. 局域网远程插件（`local.lan-remote-control`）

- **授权与监听**：远控网页和浏览器侧栏首次访问使用主机设置中的同一套账号和密码登录，不校验 Host、Origin 或扩展 ID 白名单。启用时保留本机监听，远控开关在 `127.0.0.1` 和 `0.0.0.0` 间切换并沿用用户选择。主程序内置 Browse CLI 与插件托管 MCP，保留用户停用插件的选择。获授权连接可直接修改模型/思考/工作模式/权限模式，提交工具审批、智能体回答及 Plan/Goal 决议。
- **输入区交互**：模型与思考级别共用下拉菜单，工作模式与权限模式放在选项面板；远控网页与浏览器侧栏共用。
- **产物提交**：修改此插件并提交推送前，先运行 `npm --prefix plugins/lan-remote-control run pack`，随源码一起提交当前 `.piplug`（不补提交历史旧包）；`node_modules/`、`.build/`、运行数据及认证文件不进 Git。

---

## 4. 上游同步边界

**同步原则**：紧跟上游，保留 fork 能力，尽量将定制并入上游的数据格式、接口和实现，减少长期维护的分叉。遇到阻断性冲突时，列出可行方案、对使用体验和后续维护的影响，由用户取舍。同步记录维护在 `docs/UPSTREAM-SYNC.md`。

**远控同步策略**：上游远控相关改动默认只核对并汇报新增能力，暂缓合入；经用户另行确认后再适配。继续使用 fork 的局域网远控插件和 Chrome 侧栏。

### 核心保留项
- **模型与运行时**：保留模型绑定、Google fetch 兼容、分区字体/字重（仅系统已安装字体）、浅深配色、模型配置 JSON 导入导出、技能扩展路径（linked 技能只读，界面与 host 均拒绝移动）及内置终端修复。内置供应商聊天元数据用 models.dev，Pi 1.11.0 负责运行时/认证/非聊天操作；保留独立压缩模型和思考等级、跨模型省略旧思考、同模型 DeepSeek 思考回放。自定义供应商不按模型名/端点匹配目录元数据，用户填写的窗口不被实时探测覆盖，输入区比例只调整有效预算。`/fast` 须模型绑定允许且会话开启，仅 Responses 主轮生效。
- **消息与队列**：立即发送用 SQLite 记录投递身份，核对宿主实际写入的消息 ID 后出队；旧回执仅恢复，结果不明时不自动重发。保留按会话独立回放、退避与让行的持久化 outbox。
- **回答与产物**：保留回答版本切换、差异审查及撤销。会话产物默认关闭，按轮决定采集；关闭不删除历史，清理须保护可切回的分支，分叉不复制产物。
- **状态与协调**：
  - 保留**运行状态提醒**（`runStatusReminderMinutes`，默认 0，`packages/agent-runtime/src/runtime.ts` 的 `withRunStatusReminder` 等），通过 `prepareRequest` 追加隐藏 `custom` 通知，不落盘。
  - 保留**子代理协调状态**（`customType: "subagent-coordination"`），通过 `prepareRequest` 在末尾只追加不删除，不改写请求前缀，压缩成功后归并清理。
  - 保留按时间顺序持久化模型系统状态（不提升 schema/protocol）。
- **子代理与后台任务**：内置子代理开关存 `agent-capabilities/subagent-builtins.json`，执行与修复统一为 `worker`。采用上游会话调度器、跨轮回报、分级停止和 TaskDock，`visible` 与 `runInBackground` 互斥。在此基础上保留 `TaskResume/Guide/Inspect`、跨重启上下文召回与撤销，按执行区分回执。删除会话、关闭项目及退出前停止并等待后台任务退出。
- **工作模式**：基础模式 Agent/PTC，Plan 与 Goal 共用互斥任务槽。会话专家只在绑定会话生效，不加载用户自定义模式包。保留 Goal 预算、运行中编辑、暂停收尾和移除运行，桌面与远控入口一致。
- **聊天与审查**：保留引用、批注和侧边对话。任务过程直接展示，不恢复整轮外层抽屉；工具组、思考和子代理各自折叠，用户阅读时保位。底部用量胶囊汇总任务用时、主代理吞吐与总用量，详情保留主代理、其他代理及各段统计。普通轮次支持 `flat` / `command-first` / `fully-folded`（默认 `fully-folded`）。有思考内容时始终显示，生成结束后收起。普通小组完成后保持展开，子代理使用对话拓扑，支持手动开合。审查采用原生逐次修改卡与安全撤销。
- **窗口与界面**：
  - Windows 主窗口保留 `thickFrame: true`、自定义标题栏与原生排布手势/Win11 圆角；macOS 半透明窗口默认开启且可关闭；原生窗口管理不复用上游的最大化拖动锁、渲染层双击接管和半屏最小尺寸接管。
  - 侧栏固定 275px（仅折叠/展开），显示项目运行状态、数量徽标、活动流光及会话时间。最近会话采用上游跨项目列表、拖高记忆和触底加载，复用定制会话行。项目文件夹首屏 3 条未置顶会话，每次加载更多 +5，保留二次点击删除与“关闭项目”。
  - 窗口显隐快捷键采用官方 `toggleWindow`（默认 `Alt+Shift+W`）。
- **会话与工作区**：
  - 共享副目录不转移会话归属；共用主目录的独立项目按 `projectKey` 隔离对话、记忆及删除范围。
  - 临时会话保留可选独立工作目录（草稿态首次发送才落库，删除会话不删用户目录），保留 Windows 资源管理器菜单与 macOS 访达快速操作入口（默认开启）。
  - 隔离会话采用上游 worktree 主路径（仅显式创建），可写子代理按 `delegationId` 管理独立 worktree 并合回。
  - 会话临时文件采用闲置清理（>1 GiB 闲置 24h，其余 72h），保留对话、工具输出、子代理报告/快照、附件、可视化和审查记录。
- **插件、扩展与可选能力**：
  - 会话自动命名与提示词增强由独立可选插件提供；首条消息标题回退采用上游 48 UTF-16 截取行为。
  - 生图统一通过设置中的生图模型配置和内置 `GenerateImages` 工具提供，不恢复独立的 `pi.responses-image-generation` 插件。
  - 不把上游三个演示专家插件（`pi.expert-cn-studio`、`pi.expert-rust-auditor`、`pi.expert-release-guard`）放进 `apps/desktop/resources/plugins` 内置分发；它们仅保留在 `scripts/e2e/fixtures/expert-plugins` 供预览脚本与测试显式加载，同步上游时不恢复内置。
  - Jev 分类服务默认关闭，仅本地 Agent 模式提供 `JevClassify`，密钥不混入模型导入导出。
  - 聊天固定启用平滑流式显示（跟随系统减少动态效果）和内嵌可视化。可视化采用上游会话 HTML 片段路径，浏览器页面采用主进程按会话/标签持有的后台生命周期。
  - 实时语音与本地听写暂缓接入，保留既有设置与数据库兼容；插件设置使用 `scenicThemes` 接口。
  - 云同步采用上游 S3 方案，远程项目采用上游本地智能体+远程工作区架构；云同步与远程主机在安装版隐藏、开发版仅开发者模式显示。
  - 提供商导入导出仅覆盖用户管理配置，不覆盖插件托管配置或凭据；采用官方插件市场及默认开启的宽松网络模式。
  - 按需工具激活与检索策略收口在独立纯模块 `packages/agent-runtime/src/deferred-tool-activation.ts`：支持插件通过 `PluginTool.activateOnReference` 声明引用即预激活的核心工具集（见 `docs/PLUGIN-EMBEDDING.md`），并支持 `ToolSearch` 多词/前导 `+` 批量匹配。

---

## 5. 固定同步流程

用户说“同步上游，保留我的定制”时，默认直接执行以下流程：

1. **先读边界与记录**：阅读本文件及 `docs/UPSTREAM-SYNC.md`，检查当前分支和工作区；默认在当前分支操作，不自行开分支或 worktree。
2. **获取并固定上游版本**：`git fetch https://github.com/vastsa/PI-Desktop.git main`，记录目标完整 SHA；只保留 `origin`，不新增 `upstream` 远端。
3. **默认正式 merge**：目标已是 HEAD 祖先则无需重复合并；否则使用 `git merge --no-ff --no-commit <目标SHA>`，适配后保留双父合并提交。零散修复才用 cherry-pick/补丁，不重写既有历史。
4. **逐项处理差异**：同时检查冲突与自动合并成功的改动，保留本文约定的定制。上游新功能须评估端到端完整度，不完整则暂缓并记录缺口；影响保留功能、数据兼容或公共接口的新决定集中询问。
5. **如实收尾**：提交前检查 diff（冲突、敏感信息、定制边界）。默认不跑测试/构建/服务；不得用 `git merge -s ours` 冒充适配。
6. **更新同步记录**：在 `docs/UPSTREAM-SYNC.md` 更新“最后正式合入的上游 SHA”“最后核对的上游 SHA”、对应合并提交及未合入项，并用 `git merge-base --is-ancestor <目标SHA> HEAD` 校验。
7. **增量继续**：以最后正式合入的上游节点为基线。对台账中标记「暂不采纳」的功能，只在上游新增能力时介绍变化，由用户决定是否接入。推送按授权进行，目标仅限本 fork。
