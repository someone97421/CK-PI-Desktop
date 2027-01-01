# 兼容层台账

记录本 fork 为旧数据、旧配置、旧名称或旧接口保留的兼容逻辑，方便后续定位和移除。新增、调整、接入上游或移除兼容逻辑时，同步维护本页；要求见 [AGENTS.md](../AGENTS.md)。本页初始补录来自 2026-11-14 的兼容清理，日期均按北京时间。

## 维护方式

每项使用稳定编号，记录状态、最近复核日期、对应旧格式／版本及提交依据、代码与断言入口、现行替代路径、保留原因和移除条件。来源或停止写入的发布版本不明确时写“待核实”，不要用文件最后修改时间代替格式淘汰时间。

超过一个月的旧版本兼容优先复核；是否移除以实际数据依赖、迁移完成情况和已确认的取舍为准。移除后保留日期、影响和实际验证结果，提交落定后补记提交号；相关代码和过时断言随实现清理。单纯的现行供应商协议适配不按旧版本兼容处理。

关联断言用于指出后续验证入口，不代表已经执行。本次补录只依据源码、Git 历史和静态检查，未检查真实业务数据库，未运行测试或构建。

## 索引

| 编号 | 状态 | 兼容项 | 最近复核 |
| --- | --- | --- | --- |
| COMPAT-001 | 保留 | 宿主提示词增强设置迁入可选插件 | 2026-11-14 |
| COMPAT-002 | 保留 | 旧定时任务 JSON 导入 SQLite | 2026-11-14 |
| COMPAT-003 | 保留 | ToolSearch 顶层工具激活字段读取 | 2026-11-14 |
| COMPAT-004 | 已移除 | 原生媒体子代理旧名称与持久化键 | 2026-12-17 |
| COMPAT-005 | 待确认移除 | Edit 的旧字符串替换参数桥 | 2026-11-14 |
| COMPAT-006 | 已移除 | 像素字号 `fontSize` 转换 | 2026-11-14 |
| COMPAT-007 | 已移除 | 全局 `contextCompaction` 死设置 | 2026-11-14 |
| COMPAT-008 | 已移除 | `ContextWindowSource` 类型别名 | 2026-11-14 |
| COMPAT-009 | 已移除 | `PlanProposalStatus` 类型别名 | 2026-11-14 |
| COMPAT-010 | 保留 | 旧联网搜索消息缺少正文引用位置 | 2026-11-14 |
| COMPAT-011 | 保留数据、移除旧界面与业务接口 | 局域网远控 V2 | 2026-12-27 |
| COMPAT-012 | 保留 | 模式运行 schema 29→33 与旧阶段调用 | 2026-11-17 |
| COMPAT-013 | 保留 | 崩溃留下的转录 EOF 截断行 | 2026-11-17 |
| COMPAT-014 | 已替换 | 计划审批本地权限偏好 | 2026-11-17 |
| COMPAT-015 | 保留 | 插件市场旧目录字段与元数据刷新 | 2026-11-18 |
| COMPAT-016 | 保留 | 项目目录替换时保留数据绑定 | 2026-11-22 |
| COMPAT-017 | 保留 | 旧附件记录、源码行引用与音视频理解结果 | 2026-12-27 |
| COMPAT-018 | 保留 | 旧单文件夹项目、附加指令与本地目录共享 | 2026-12-21 |
| COMPAT-019 | 部分保留 | 旧聊天设置、技能文本与 Anthropic 模型绑定 | 2026-12-02 |
| COMPAT-020 | 已移除 | 子代理状态栏的旧执行计数回退 | 2026-12-02 |
| COMPAT-022 | 保留 | 模型媒体传输与 Base64 单文件上限 | 2026-12-17 |
| COMPAT-021 | 保留 | 工具参数别名及旧转录中的路径 | 2026-11-28 |
| COMPAT-023 | 保留 | 上游数据库 schema 33→36、旧队列与回报 | 2026-12-02 |
| COMPAT-024 | 保留 | Litterbox 单站配置扩展为公网托管链 | 2026-12-03 |
| COMPAT-025 | 保留 | 通用插件引用与旧浏览器引用并存 | 2026-12-03 |
| COMPAT-026 | 保留 | 长会话恢复、历史回放与 Pi 1.8 生图路由 | 2027-01-01 |
| COMPAT-027 | 保留 | AI 重试次数读取旧版无限重试开关 | 2026-12-04 |
| COMPAT-028 | 保留 | MCP Key／OAuth 两档权限迁为四个独立开关 | 2026-12-04 |
| COMPAT-029 | 保留 | 协作思考级别、文件打开请求标识及 MCP 执行回执 | 2026-12-11 |
| COMPAT-030 | 保留 | 长期 Goal、schema 36/37→38 与回退 | 2026-12-13 |
| COMPAT-031 | 保留 | 画布桥接与旧宿主、媒体及审批返回 | 2027-01-01 |
| COMPAT-032 | 保留 | schema 38→40、PTC、跨轮回报及退役设置 | 2026-12-20 |
| COMPAT-033 | 保留 | schema 40→44、任务槽、旧投递回执与回答产物 | 2026-12-22 |
| COMPAT-034 | 保留 | 内置终端切换到 PI-Terminal-CK | 2026-12-24 |
| COMPAT-035 | 保留 | schema 44→46、共享目录归属和 Goal 定时恢复 | 2026-12-25 |
| COMPAT-036 | 保留 | 自定义角色扩展、私有技能与供应商重试规则 | 2026-12-29 |
| COMPAT-037 | 保留 | Cloud 实例休眠、定时唤醒与云 MCP | 2027-01-01 |
| COMPAT-038 | 保留 | Cloud 公共依赖卷与旧实例、离线备份 | 2027-01-01 |

## 仍需跟踪

### COMPAT-038：Cloud 公共依赖卷

- 新增独立卷 `ck-cloud_shared-deps`，不改 `platform.json`、用户卷或项目依赖清单。未挂载的旧实例继续使用原环境，按[部署说明](../docker/README.md)保留数据重建后接入。发布或回滚只在下次启动时切换，环境不兼容时保留私有包，诊断提示重新构建。
- 离线备份按清单识别可选公共卷；旧备份仍可用。含公共卷的备份需用新版 `backup.py` 恢复，跨架构迁移按原清单重建。移除兼容前须确认不再需要恢复无公共卷的旧归档。

### COMPAT-037：Cloud 休眠与云 MCP

- **保留，2026-12-30**。管理卷 `platform.json` 中已有实例缺少 `idleMinutes` 时按永不休眠处理；仅 `sleeping` 标记允许按需启动，缺少 `mcp` 时入口关闭。新实例默认 30 分钟。云端授权与桌面版分开，恢复时保留整个管理卷（含 `mcp.key`）。实例业务库 schema 不变。入口：[平台](../apps/cloud-manager/platform.mjs)、[网关](../apps/cloud-manager/mcp.mjs)。
- **F011 候选，2027-01-01**。F010 构建注入的队列占用和 `goals.cloudActivity` 已移至共享实现；容器通过 `PI_DESKTOP_RESUME_SCHEDULE` 保留休眠前到期点，桌面默认仍重算。管理端接口及业务目录不变；独立 Chromium 使用 `home/.pi-desktop/chromium/profile`，不假定 Electron 登录态通用。仅用原卷副本测试；回退使用原镜像及原卷，不把测试副本反向覆盖。旧入口保留至 [F011 验收](CLOUD-DECISIONS.md) 完成。断言：[双实例恢复](../apps/cloud-server/server.test.mjs)、[浏览器](../apps/cloud-server/browser/browser.test.mjs)。
- 旧助手镜像不支持活动探测与内部执行通道，探测失败不自动停止。需更新两个镜像并用原卷重建实例。回退前关闭云 MCP、撤销授权并唤醒休眠实例；旧版管理中心不处理定时唤醒。详细步骤见 [部署说明](../docker/README.md)。

### COMPAT-036：角色扩展、插件运行与重试规则

- **保留，2026-12-29**。从 `1005fad92` 合并上游 `f838cc79e`（#3221、#3195、#3067）。schema 46、Host protocol 11、转录格式 2 不变，不迁移业务库。
- 旧角色没有 `extensionLoading` 时继续采用原工具范围。更新时省略表示保留，`{}` 清除扩展选择；保留备用模型思考档位、回报间隔及自定义字段。`privateSkillBinding` 关联业务目录下的 `subagent-private-skills/`。回退前一起备份角色文件和私有技能目录，旧客户端不能执行新策略，也可能在编辑角色时丢掉绑定。旧角色仍可使用，不强制重写。入口：`crates/host-core/src/user_subagents.rs`、`user_subagents/save.rs`、`user_subagents/private_skill_tests.rs`。
- 插件按需保存的隐藏运行会话使用既有 KV 的 `host.plugin-agent.sessions.v1`，旧版不提供新接口；独立于普通对话和 TaskResume 快照。入口：`crates/host-core/src/plugin_agent/durable.rs`、`plugin_agent/tests.rs`。
- `providerRetryRules` 缺省为空，不改变原有请求分类；命中规则仍消耗 `providerRetryCount` 预算，旧布尔设置见 COMPAT-027。入口：`packages/shared/src/provider-retry-rules.ts`、`packages/host-runtime/src/launch-resolver.test.ts`。旧格式退出使用且不再与旧客户端共用配置后再复核兼容分支。

### COMPAT-035：schema 44→46 与共享目录

[迁移入口](../crates/host-core/src/db/repositories.rs) 每步备份。44→45 仅标记共享目录语义，防止旧版按旧归属规则删除其他项目的会话；继续用 `projectKey` 区分同主目录的独立项目。45→46 为 `session_goal_state` 增加 `due_id`，为已有定时检查点补发身份；同一时间重新安排的任务不能被旧回执清除。协议 11、转录格式 2 不变。

共用业务目录的旧版不能直接打开新库。回退前完全退出所有共用该目录的程序，另存当前数据，恢复目标版本对应的迁移前备份；不要调低 `user_version`。备份不含升级后的新增数据。

旧模型未配置 `contextWindowPercent` 时按原窗口使用，恢复 100% 时移除该偏好。旧子代理报告以 `delegationId` 标识首次投递，续跑使用独立的 `deliveryId`，不把未确认结果自动重跑。

子代理设置按 `providerId/modelId` 保存主模型、备用模型及其思考档位，`mcp:` 绑定不变。旧名称或厂商别名仅在能确定账号时解析，编辑保存、配置导入和在设置中重命名关联提供商时转换；歧义或已失效的旧名称需重新选择，不根据同名模型猜测账号。主模型解析失败时仅按显式备用顺序选择，不自动改用父模型。

### COMPAT-034：内置终端切换

仅分发 `cc.fee.pi-terminal`。沿用该 ID 的启用状态、作用域、设置、SSH 档案和凭据；同版或更高版本的用户副本仍优先。原 `pi.terminal` 的内置记录随启动移除，不删除其数据，也不把旧 Shell profiles 当作 SSH 档案导入。用户另行安装的旧插件仍归用户管理，出现两个入口时可在插件页停用旧版。

源码在 `someone97421/PI-Terminal-CK`，更新时用 `npm ci`、`npm run builtin` 生成 `dist/stage`，整体替换 [固定版本资源](../apps/desktop/resources/plugins/cc.fee.pi-terminal/manifest.json)，保留六平台 helper、字体资源和许可证。桌面构建不访问插件源码仓库。

### COMPAT-033：schema 40→44 与会话 Epoch 2

[迁移入口](../crates/host-core/src/db/repositories.rs) 逐步备份并提交：40→41 增加队列投递身份与会话 Epoch 2，41→42 建产物索引，42→43 统一不可用原因，43→44 为未采用 Epoch 2 的稳定版库补迁移。协议 11、转录格式 2 不变。回退到旧版须完全退出应用、另存当前数据并恢复对应迁移前备份，不能改低 `user_version`；旧备份不含升级后的写入。

[Epoch 迁移](../crates/host-core/src/db/epoch_migration.rs) 保留普通历史和排队消息。内置 PTC 保持 PTC；旧 Plan、Goal 和自定义模式归入 Agent。未完成的旧模式运行及 Plan 审批/执行会中断，旧活动或暂停的 Goal 被标为放弃，定时恢复取消，旧排队 Goal 启动项移除。迁移记入审计，原始状态可查迁移前备份，不能直接续跑。自定义模式目录不再加载或写入，不删除用户文件。

立即发送按服务端消息 ID 对账，旧 `queued-steering-receipts.json` 仅用于恢复：已接受项补写历史，不明项保留核对，不自动重发。`sessionArtifactsEnabled` 缺省关闭；开关只影响后续采集，历史仍可查。可切回的回答保留对应轮次和对象，分叉不复制产物。启动时为缺少回答版本索引的同版本数据库补建表，不重构已丢失的历史。

### COMPAT-032：schema 38→40 与跨轮调度

2026-12-20 对齐上游 `9314ae932`。Host 在每步迁移前备份：[38→39](../crates/host-core/src/db/context_strategy_migration.rs) 增加可重建的策略缓存；[39→40](../crates/host-core/src/db/ptc_migration.rs) 区分旧自定义 `ptc` 和内置模式，保留有效快照，无法确认的旧会话按 Plan 处理，旧默认及定时任务的 `ptc` 回到 Agent。协议 11、转录格式 2 不变。共用数据目录回退时先完全退出两版程序、另存现有数据，再恢复目标版本对应的迁移前备份；不能仅下调 `user_version`，备份后的新增记录不会随旧库恢复。

压缩后携带的轮数 `contextRetainedTurns`（`auto` 或非负整数）按用户消息与 Agent 最终正文成对计算，进行中的请求不占轮数。未设置时，旧 `contextStrategy: pi-desktop` 对应 0，`codex` 或未选择对应自动；插件仍独立处理。保存时保留旧策略 ID。新问答沿用 `recent_window`，以 `retainedTailBeforeSummary` 标记放在摘要前。旧 `codex-users-v1` 按原样恢复，不补造旧回复或重写历史。旧版忽略新标记，按摘要在前恢复窗口，后续压缩不支持按轮保留问答。

旧 `TaskWait` 只用于历史展示；新任务按会话调度，续跑按执行区分投递回执。旧子代理快照无 `writeScope` 时沿用角色权限；显式指定的写入范围随快照恢复。旧 `scheduledTasksEnabled` 不再暂停调度，仍启用的任务将恢复运行，需按任务暂停。最近会话改用设备本地高度和折叠状态，不沿用旧分页设置。保留迁移链和旧转录读取，直至不再支持相关数据库与历史记录。核查入口：[迁移调度](../crates/host-core/src/db/repositories.rs)、[任务调度](../packages/agent-runtime/src/subagent-scheduler.ts)。

用量账本可选记录请求的 `thinkingLevel`，分模型小计可选汇总 `thinkingLevels`。旧 MCP 记录仍按完整委派标识匹配 `Task` 回执；普通模型不从委派或当前设置反推历史档位，无需迁移。
压缩检查点的顶层模型继续用于计算主会话容量，`details.summaryModelId` 标识摘要模型。缺少该字段的旧记录只从自身 `usage.desktopUsage` 恢复摘要模型，无凭据时不显示。

旧 `session-message-outbox.json` 可能含子代理摘要截断留下的孤立 UTF-16 代理项。[Host 发送端](../packages/host-runtime/src/host-process.ts) 在回放时仅将残缺字符替换为 `U+FFFD`，保留完整字符与字面转义。无需删队列或迁移数据库；等待超时不是写入回执，未确认项保留供后续回放。核查入口：[队列恢复](../apps/desktop/test/persistence-outbox.test.mjs)。

待写文件仍为同一数组，按会话独立回放，保留同会话顺序、失败退避与让行。桌面和局域网远控打开最新对话时可随 `sessionGet` 请求 `includePending`；可选 `pendingMessages` 仅用于按消息 ID 合并显示，不计入 Host 分页坐标或持久化凭证。任务完成通知可另带 `taskFinalMessage`，只补同一任务缺失的回复，不改变任务根或重复写入。旧客户端忽略新增字段，旧主程序仍只返回正式历史。

插件可按需在 `session.get` 请求 `includeBackgroundWork`，在 `session.listMessages` 请求 `includeTurnInfo`。未请求时返回结构不变。内置追问按同一用户请求合并主轮与续跑的最终正文，旧记录缺轮次信息时仍取最后一条回复。旧宿主不返回后台状态，单独更新插件不能识别待回报任务。

旧子代理实时摘要缺少 `executionId` 时用 `delegationId` 匹配首次执行。旧设置入口 `general`、`ai` 分别落到外观、智能体行为；带搜索锚点时按设置项归属跳转。未配置 `sidebarModules` 的模块默认显示，关闭定时任务入口不影响调度。模式包兼容已由 COMPAT-033 取代。

首页动画沿用 `homeMascotSource`，`builtin` 对应默认光团插件，`media` 或缺省仍优先显示已有自定义媒体，第三方动画 ID 不变。关闭光团不会改写来源或删除文件；无可用自定义内容时不显示。开屏自定义视频和图标、系统应用图标均独立于插件开关。

`session.moveProject` 沿用原有目录字符串，显式 `projectPath: null` 表示脱离项目；缺失或空白仍报错，旧 Host 不支持脱离。未首发的项目草稿切到临时空间时只转交输入与会话配置，不迁移原项目会话。`fsResolveRef` 可随临时草稿传入与文件索引相同的 `temporaryWorkspacePath`，已落库会话仍以 `sessionId` 为准。

快捷短语改存应用设置 `quickPhrases`，无需变更数据库结构。仅桌面端在字段缺失时读取旧 `localStorage` 键 `pi.desktop.quickPhrases`，保留原 ID 和顺序，保存成功且旧值未变化后才清除旧键；空数组不重新导入。旧版不读取数据库中的短语，回退前需另行备份。核查入口：[快捷短语迁移](../apps/desktop/src/lib/quick-phrases.ts)。

### COMPAT-031：画布桥接与旧宿主、媒体及审批返回

[审批卡片](../plugins/canvas-bridge/approvals.cjs) 单卡优先读取 `canvas_confirmation`，旧服务没有该工具时沿用 `canvas_work_state`。审批相关回执兼容原始 `data` 和 `resultPage`，只续读同一快照，不重发写操作。保留原卡片索引，历史工具缺 `turnId` 时按执行时的 `taskId` 匹配。

[画布桥接](../plugins/canvas-bridge/main.cjs) 按连接发现的参数补传 `imageDetail`；旧服务缺少该字段时不发送，缺少 `canvas_view_images` 时标出未补取项。仅补取首批 6 个不同资产之后的缩略图，不改变显式原图请求。服务统一提供完整逐项预览结果后可删除补取逻辑。

[画布连接](../plugins/canvas-bridge/connection.cjs) 的 NAS 持久 Key 已含成员路由；旧凭据仍通过网关申请 `X-Canvas-Mcp-Ticket`。旧缓存申请票据返回 404 时，通过已登录页面重新获取一次当前 Key，不轮换密钥。停止支持旧网关后可移除申请和转发票据的分支。双端插件独立保存连接，不读取 PI 的会话和审批索引。

[宿主能力](PLUGIN-EMBEDDING.md#工具媒体与后台续行) 均为可选。旧宿主保留单图、MP3 导出及最长 85 秒同步等待；新宿主按能力提供编号拼图、单条音轨与任务续行。`plugin-tasks-v1.json` 独立存储任务归属和工作键，旧版不读取，无需迁移现有连接或转录。降级前应停止待办，避免升级回来后补查。覆盖：[画布工作流](../apps/desktop/test/canvas-bridge-workflow.test.mjs)、[队列恢复与撤销](../apps/desktop/test/plugin-tasks.test.mjs)。

### COMPAT-030：长期 Goal 与 schema 36/37→38

新宿主首次打开共用的 v36 或 v37 数据库时，先备份，再在事务中创建或补齐 `session_goal_state`。保留现有目标和用量，补齐分次用量列及 `acceptance_revision`（旧记录默认 1）。旧会话不自动转换为长期目标，旧 `session_goals` 历史不改写。`modes.start` 仅在显式传入 `persistentGoal` 时为新运行创建长期目标；领取与完成时传递验收版本，桌面、Host 和运行时应配套更新。protocol 11、转录格式 2 不变。

只支持 v37 及以前版本的程序不能打开升级后的共用库。回退前先停用新程序并另存升级后数据，再用升级前备份恢复；仅替换程序不会回退数据库。

### COMPAT-028：MCP 授权记录 v1 → v2

`plugins/lan-remote-control/mcp/store.cjs` 读取旧凭据时逐条转换：`read` 仅可读，`write` 开启可读和收发消息；两者均不开启编辑或终端。ID、Key、令牌、客户端和完成事件订阅不变。下次正常保存写入 v2；旧版插件不能读取 v2。旧格式来自 `34cfc63a1` 及之前版本，仍需支持未升级的凭据；确认无需读取 v1 后再移除。迁移、原令牌和重载断言见插件 `scripts/mcp-http.test.mjs`。

### COMPAT-027：AI 重试次数读取旧版无限重试开关

设置、同步与配置分享统一使用 `providerRetryCount`。旧配置中的 `infiniteProviderRetry: true` 对应 `0`（无限），`false` 或缺省对应 `10`。两个字段同时出现时以有效的新数值为准。旧配置文件仍可导入，待不再支持旧备份后再复核。断言见 `apps/desktop/test/settings-roundtrip.test.mjs`。

### COMPAT-001：宿主提示词增强设置迁入可选插件

- **来源与替代**：2026-10-08，`77932d652` 将提示词增强移入可选插件。旧宿主 `promptEnhancement*` 设置由插件自己的 `modelKey`、思考级别和模板设置替代；旧格式对应的最后一个发布版本待核实。
- **入口与断言**：[迁移实现](../apps/desktop/electron/main/plugin-prompt-enhancement-migration.ts)、[插件加载接线](../apps/desktop/electron/main/plugin-runtime.ts)、[迁移断言](../apps/desktop/test/plugin-prompt-enhancement-migration.test.mjs)。
- **保留原因**：迁移在首次加载 `pi.prompt-enhancement` 时执行，用户可能此前没有安装插件；已有插件值优先，完成标记防止重复覆盖。
- **移除条件**：确认支持范围内不再需要宿主旧设置导入，或将这批设置迁移到必经路径；核对首次安装、已配置插件及重复加载行为后，一起清理服务接线、旧字段和相关断言。状态为保留，最近复核 2026-11-14。

### COMPAT-002：旧定时任务 JSON 导入 SQLite

- **来源与替代**：旧 `scheduled-tasks.json` 由宿主 SQLite 定时任务存储替代。桌面导入入口可追溯到 2026-09-12 的 `29763bee2`，这是文件抽取节点；旧格式停止写入的首个发布版本待核实。
- **入口与断言**：[桌面导入器](../apps/desktop/electron/main/runtime/scheduled.ts)、[启动接线](../apps/desktop/electron/main/runtime/host.ts)、[RPC](../crates/host-core/src/rpc/scheduled_rpc.rs)、[宿主导入实现及断言](../crates/host-core/src/scheduled.rs)。
- **保留原因**：未迁移的旧 JSON 仍可在启动时导入，成功后改名为 `.imported.bak`。
- **移除条件**：明确停止支持仅有旧 JSON 的升级来源，或确认其已全部迁移后，移除桌面导入链和 `scheduled.import` 专用 RPC。`import_tasks` 仍被[云同步应用](../crates/host-core/src/config_sync/apply.rs)使用，应保留这条现行用途。状态为保留，最近复核 2026-11-14。

### COMPAT-003：ToolSearch 顶层工具激活字段读取

- **来源与替代**：旧消息把 `addedToolNames` 放在顶层，现行写入放在 `details.addedToolNames`；替换节点为 2026-09-21 的 `c9db30629`，对应发布版本待核实。
- **入口与断言**：[运行时历史恢复与断言](../packages/agent-runtime/src/runtime.ts)、[检查点读取](../packages/agent-runtime/src/subagent-checkpoint.ts)、[运行时测试](../packages/agent-runtime/src/runtime.test.ts)。
- **保留原因**：旧对话和子代理快照可能仍带有顶层字段，恢复延迟工具激活状态时会读取它；仅升级转录的存储格式不等于已归一每条消息的业务字段。
- **移除条件**：完成旧消息与快照中该字段的归一，或明确接受不再恢复对应旧工具激活状态；复核跨轮历史重建、压缩和快照召回后再删除读取分支。状态为保留，最近复核 2026-11-14。

### COMPAT-004：原生媒体子代理旧名称与持久化键

已移除内置音视频分析子代理及专用名称映射。已存开关不再启用该预设；用户自定义定义按自己的名称加载，不修改用户文件和历史任务。

### COMPAT-005：Edit 的旧字符串替换参数桥

- **来源与替代**：2026-10-01（北京时间）的 `ecaf4c643` 引入 `old_string/new_string` 到行锚定操作的适配，2026-10-05 的 `af701dea5` 修正部分行替换。现行工具声明使用 `tag/ops`。
- **入口与断言**：[工具执行与旧参数断言](../crates/host-core/src/tools/mod.rs)、[失败编辑审查断言](../crates/host-core/src/rpc/review_rpc_tests.rs)；运行时旧参数处理还需核对[运行时实现](../packages/agent-runtime/src/runtime.ts)。
- **保留原因／待核实**：这是工具接口形状兼容，历史工具调用不会因此自动重放；移除会改变实时调用可接受的参数形状。本轮旧数据清理未调整该接口。
- **移除条件**：核实当前调用和归一链不再依赖旧形状，确认停用旧参数后，连同执行适配、专用错误码和相关断言一起移除。状态为待确认移除，最近复核 2026-11-14。

### COMPAT-010：旧联网搜索消息缺少正文引用位置

- **来源与替代**：截至 `c54d8ffd3`，供应商引用只归一网址和标题，旧转录可能在正文中保留 `cite` 内部标记而没有位置映射；对应最后一个发布版本待核实。现行写入为可选 `HostedSearch.citations`，按助手正文保存网址、标题及可用的起止位置，继续沿用转录格式 2、schema 29 / protocol 11。
- **入口与断言**：[采集归一](../packages/shared/src/native-web-search.ts)、[正文显示](../apps/desktop/src/lib/assistant-citations.ts)、[共享数据断言](../packages/shared/src/native-web-search.test.ts)、[正文渲染断言](../apps/desktop/test/assistant-citations.test.mjs)、[供应商采集断言](../packages/agent-runtime/src/hosted-search-contract.test.ts)。
- **保留原因与行为**：旧消息不回写、不猜测编号与网址的对应关系；仅在助手正文显示时隐藏无法解析的内部引用标记，代码示例、用户消息和搜索来源列表保留。新消息按供应商明确提供的位置显示链接；可选字段缺失仍可读取。
- **移除条件与验证依据**：仅在不再支持这批历史正文、且供应商均不再输出未定位标记时评估移除兜底。本轮核对真实会话转录和数据通路，新增回归用例，执行改动文件静态类型诊断及与基线对照；未执行回归测试、构建或界面实测。状态为保留，最近复核 2026-11-14。

### COMPAT-011：局域网远控 V2

- **来源与替代**：V1 最后源码基线为 `5ec6b15fc`（插件 `0.2.41`），源码快照、原始插件包和校验值已存入 [V1 归档](archive/lan-remote-control-v1/README.md)，自 2026-11-16 起停止维护。按用户重新开发 V2 的要求，删除 V1 的 `web/`、`panel/`、独立聊天适配器与操作表；原版 Renderer 和宿主既有 IPC 接替聊天、项目、模型、模式与审批操作。旧聊天 RPC 不再提供兼容入口，`/api/rpc` 只保留声明过的 Browse 转换操作。
- **保留数据与入口**：[插件入口](../plugins/lan-remote-control/main.cjs)沿用 `local.lan-remote-control` 的数据目录和 `port`、`bindAddress`、`autoStart` 设置。`bindAddress` 只影响首选直连链接。[认证存储](../plugins/lan-remote-control/server/auth.cjs)沿用 `remote-access.json` version 1 的密码哈希与设备记录，缺少 `password.username` 时读取为 `admin`。保存账号密码时才写入新字段并撤销旧会话，无需批量迁移。
- **损坏时重置**：读取认证文件时，编码、JSON 或认证记录损坏会直接删除 `remote-access.json`，不留备份，回到未设置密码状态。重新设置后设备需重新登录；不清理端口、自动启动设置或 MCP 数据。文件无法读取或版本不受支持时保留原件。
- **行为与移除条件**：不复制旧界面、不提供页面回退；Renderer 或宿主转换能力缺失时明确失败。认证与开启意图仍有实际数据依赖，需先提供显式迁移方案并核实数据后才能移除读取。旧界面及业务接口的移除结论保留在本项。
- **插件弹窗和浏览器投射**：沿用 V2 设备认证。`@panel` 使用 `ui.panel` 和原有视图实例接口；`ready.browserStream` 标记支持按连接订阅的二进制画面。旧客户端忽略新字段，不主动接收画面；新客户端遇到不支持投射的旧插件提示升级，不回退到桌面开窗。
- **即开即用调整（2026-11-16，插件 2.0.15，源码提交见本项 Git 历史）**：此前插件 2.0.14（桌面源码 `6028bf8f8`）依赖 PATH 中的 Browse 且仅在 `autoStart` 时监听；现由[固定源码构建](../scripts/prepare-builtin-browse.mjs)与[宿主路径解析](../apps/desktop/electron/main/bundled-browse.ts)交付 CLI，既有插件托管 MCP 声明接替用户手写配置。裸 `browse` 优先使用内置路径，显式可执行路径沿原行为；非内置宿主的 bridge 仍可查找 PATH，待不再支持独立插件宿主后评估移除。插件启用时常驻回环通道，`autoStart` 只控制私网远控意图，既有端口、密码及设备文件保持兼容，用户明确禁用插件的状态不被覆盖。
- **统一登录与远控入口**：网页和侧栏自 2026-11-19 起使用 `/api/login` 提交账号和密码，共用持久化设备会话；删除 `/api/extension-session` 和扩展 ID 设置，旧值不再读取。旧账号兜底需保留至不再支持无用户名的认证文件。2026-12-27 起开启网页远控时同端口监听 IPv4 与可用的 IPv6，MCP 保留独立的 IPv4 开关。远端画布以一次性相对入口和沙箱资源路径替代独立端口和跨端口 Cookie；旧版远控插件与新版渲染器不能混用画布，需同步更新并刷新网页。原有设备、NAS 凭据和项目不迁移。
- **验证依据**：[网络/IPC/资源测试](../plugins/lan-remote-control/scripts/ipc.test.mjs)、[生命周期测试](../plugins/lan-remote-control/scripts/lifecycle.test.mjs)及插件投影/文件/准星回归共 62 项通过，扩展会话与侧栏 20 项、桌面内置插件配置 12 项通过，扩展类型检查与插件 2.0.15 pack 通过。桌面 typecheck 仍有原有 21 项诊断，归一行号后与修改前日志一致。新版桌面由预发布 Actions 构建，真实安装升级、手机与 Chrome 全流程验收尚未进行。最近复核 2026-11-16。
- **浏览器历史兼容（2026-11-17）**：[历史桥接](../plugins/lan-remote-control/adapter/projection.js)继续读取 `a1704ec47` 引入的 `history.state.__piLanProjection` 与 `projects`、`chat`、`workpanel` 三层深度。新增设置目录和设置详情，记录设置入口层和可选分类意图，统一由 [Renderer 事件桥接](../apps/desktop/src/lib/web-projection.ts)恢复界面。旧记录会随浏览器历史自然淘汰，既有三层仍使用相同格式，无需单独迁移或移除读取。旧布局样式路由随布局迁入 Renderer 而移除。[投影回归用例](../plugins/lan-remote-control/scripts/projection.test.mjs)覆盖旧记录、前进后退与设置分类恢复，本轮仅静态检查。
- **可选 MCP 连接器（2026-12-03）**：`/mcp` 与 `/mcp/oauth` 复用原实际监听端口；新增 `mcp` 设置缺失时三个开关默认关闭，原网页、设备认证文件和本机 MCP 的行为不变。网页与 MCP 各自在请求入口控制局域网范围，不互相开放。Key/OAuth 由宿主加密保存到独立 `remote-connector-credentials.enc`，不迁移或覆盖 `remote-access.json`，也不进入普通配置导出；只有授权管理面板可读取 Key 原文。宿主新增插件专用 `connector/*` 操作，旧本机 MCP 不公布它们。队列到真实轮次的对应关系使用已有 KV 表，不提升 schema/protocol；日报直接读取消息索引。`remote-connector-receipts.json` 是独立 version 1 请求回执：保存摘要与公开结果，完成记录保留七天，未确认记录保留，重启后不会自动重发未确认请求。入口与验证见 [接入文档](../plugins/lan-remote-control/MCP-CONNECTOR.md)、[实际验收记录](../plugins/lan-remote-control/MCP-VERIFICATION.md)。
- **macOS 安装版远控凭据（2026-12-24）**：首次启动将旧 Electron `safeStorage` 的 `v10` 密文解密，改用独立签名助手保管的钥匙串密钥和 AES-GCM（`CKMCP` + 版本字节 `01`），回读一致后才原子替换同一文件。失败保留原件；普通读写不弹窗、不退回旧存储，授权异常可在本机应用菜单选择「修复远控凭据」。原网页与设备认证不变。旧版及开发版不能读取新密文，如需回退应在升级前备份原文件，恢复旧备份会回退之后的授权与撤销记录。其他平台沿用 `safeStorage`。
- OAuth MCP Events 在同一 version 1 密文中增加可选的顶层 `eventSubscriptions`。旧数据缺省为空，回退旧插件时管理面板仍只展示原有 Key 和 grant 字段。插件数据目录的 `mcp-completion-receipts/` 按订阅保存事件摘要，用于跨重启去重。

### COMPAT-012：模式运行 schema 29→33 与旧阶段调用

- **来源与替代**：本轮从上游 `39954dbb3375bd2037e5203e147346b7bbd33240` 同步到 `fcd958ae46110d68ffb77b054138c62ce0bd38ef`，沿既有迁移链逐步升级。v30 增加实际活跃耗时和队列 `start_goal` 兼容列；v31 增加可选完成／阻塞报告；v32 放宽旧 `sessions.mode` 约束；v33 清理已撤回 Goal 候选的 `turn_execution_snapshot` 触发器并幂等修复约束。protocol 11、转录格式 2 保持不变。
- **入口与断言**：[升级调度](../crates/host-core/src/db/repositories.rs)、[v30](../crates/host-core/src/db/mode_run_elapsed_migration.rs)、[v31](../crates/host-core/src/db/completion_report_migration.rs)、[v32](../crates/host-core/src/db/session_mode_migration.rs)、[v33](../crates/host-core/src/db/legacy_goal_migration.rs)、[报告校验](../crates/host-core/src/mode_runs/completion_report.rs)、[迁移断言](../crates/host-core/src/db/session_mode_migration_tests.rs)。
- **兼容行为**：每步升级前备份，表重建保留既有索引、触发器并核对外键；旧运行耗时从 0 开始，不按创建时间猜测；报告可省略，旧 `CompleteStage` 调用继续使用退出检查。`start_goal` 默认 0，fork 业务入口不提供新 Goal 替换／自动复位。已保存 `goalBudget` 优先于 Goal 定义的预算，缺省时采用定义预算；单次运行编辑优先并仅作用于该运行。历史记录和已有运行快照保留。
- **移除条件与验证依据**：支持 schema 29 等旧库升级期间保留迁移；停止支持旧阶段调用前不得把 report 改成必填。旧安装包不能打开 schema 33，完整回退须保留升级前业务目录，单独数据库备份不覆盖既有转录转换。本轮只做源码及迁移链静态核对，相关断言未执行，未操作真实业务数据库。最近复核 2026-11-17。

### COMPAT-013：崩溃留下的转录 EOF 截断行

- **来源与替代**：上游 `fe68b42b4`、`4534e9fe9`、`6de6df6f3` 修复进程中断可能留下的不完整末行；此前 fork 基线 `39954dbb33` 的读取／写入校验可能因此拒绝整份转录。现行恢复按 JSON 解析器的 EOF 类型识别截断，不依赖错误文本。
- **入口与断言**：[转录读取](../crates/host-core/src/transcripts.rs)、[二进制完整性校验](../crates/host-core/src/transcripts/binary_integrity.rs)、[存储恢复](../crates/host-core/src/transcripts/binary_storage.rs)、[断言](../crates/host-core/src/transcripts/binary_integrity_tests.rs)。
- **保留原因与移除条件**：恢复崩溃前的完整记录，读取和存储验证均容忍 EOF 截断行；完整损坏仍返回错误，不伪造 outbox 成功。只要进程中断仍可能留下这类尾行就保留，不主动重写历史转录格式。静态核对通过，未执行恢复用例或打开真实转录。最近复核 2026-11-17。

### COMPAT-015：插件市场旧目录字段与元数据刷新

- 上游 `047c4eab1` 修复目录多词字段被忽略的问题。`crates/host-core/src/plugins/model.rs` 按 camelCase 读取中心响应，同时接受旧快照的 snake_case 字段。
- `crates/host-core/src/plugins/marketplace.rs` 的 `migrate_catalog_metadata` 会检查已有快照、所选官方渠道及来源 URL。无环境覆盖、缓存来源匹配且 `metadataGeneration` 缺失或小于 2 时，从官方渠道重新获取目录。成功后在 `plugins/market/cache-meta.json` 写入代数 2，网络失败保留原快照，下次启动可重试。
- 旧目录快照仍可能随备份恢复。待支持范围内的快照均已更新、旧备份恢复也有替代迁移路径，并验证首次升级、离线重试和多渠道切换后，方可移除别名和刷新分支。本轮静态核对序列化字段及刷新路径。

### COMPAT-016：项目目录替换时保留数据绑定

- **来源**　上游 #2473（`8a96c9bb3`），适用于 schema 33 的既有项目和会话数据。
- **入口**　`project.group.update` 经 `db/project_groups.rs` 进入 `db/project_path_migration.rs`。旧根明确缺失且替换目录存在、无自有会话、任务或记忆时，沿用项目 ID，保留会话归属并迁移项目记忆及定时任务。显式绑定旧根的任务工作目录随之更新。
- **保留条件**　存在受影响的 worktree、冲突的初始化命令、活跃轮次或任务、未结束的模式运行，或绑定旧根子目录的任务时，继续沿用组根替换和原项目绑定。桌面启动准备及仅由桌面跟踪的手动压缩仍存在宿主不可见的窗口。
- **移除条件与验证依据**　等到 Git 登记、双向链接和活跃执行可一并协调后，再评估扩展迁移。已静态核对 `db/tests.rs` 的迁移与回退断言和 `rpc/mod.rs` 的工作区跟随断言。未执行测试或修改真实业务数据库。

### COMPAT-017：旧附件记录、源码行引用与音视频理解结果

- **来源与替代**　上游 #2129（`7b8c31690`）。消息附件、队列附件和转录附件块增加可选 `lineRange`，按从 1 开始的闭区间记录。旧记录缺少该字段时继续按原类型读取。
- **入口**　`packages/shared/src/file-line-reference.ts` 校验范围，`apps/desktop/electron/main/prompt-attachments.ts` 准备附件，`crates/host-core/src/sessions.rs` 读写转录附件块。源码行引用发送时读取实际文件内容，历史只保存引用元数据。
- **音视频理解**　附件块可选 `audioUnderstanding` / `videoUnderstanding`，分别保存 `audioId` / `videoId` 及 `text`、`providerId`、`modelId`、`createdAt`、`promptHash`，不混入正文。视频独立使用 `video_` 前缀和 `videoEnhancement`，默认关闭。
- **录音转写**　录音附件可选 `voiceTranscript: { text, source }`，来源为 `native` 或 `enhancement`。完整转写随附件保存并进入搜索索引，不替换正文；旧记录无此字段仍按原方式展示，不回填、不迁移。原生转写通过待写队列的 `voice` 项按会话、消息和附件引用回填。
- **指哪说哪**　新录音与指引页通过同条消息内附件名的配对标记关联，带图的 `audioId` 由音频和有序图片引用共同确定。普通音频及未标记的旧录音沿用原 ID 和时长识别，回听时不推测图片归属，无需迁移。
- **录音快捷键**　沿用本机 `pi.desktop.voiceRecordRightAlt` 保存启用状态，保留旧版显式关闭的选择。未设置时默认启用右 Alt；自定义绑定和全局监听单独保存，全局默认关闭。
- **验证依据**　`sessions.rs` 附件往返用例覆盖旧附件、源码行引用与音视频摘要。

### COMPAT-018：旧单文件夹项目、附加指令与本地目录共享

- 基线 `1eeb26153` 的单文件夹项目可能只有按路径投影的旧记录，项目组指令使用既有的组级存储。
- `project.group.update` 支持可选 `instructions`。旧调用省略字段时保留已有指令。旧单文件夹项目首次保存非空指令时沿用项目组升级流程，保留项目 ID 和会话绑定。清空后忽略该指令。没有数据库迁移。
- 新建或编辑项目组时，若借用的副目录原本是有会话、计划任务或路径记忆的独立旧项目，则在同一事务中将它保存成独立单目录组，复制其记忆并保留原项目 ID。普通副目录后来新增会话不会因此单独成组。旧记录未保存借用前的归属，不按时间推断或自动拆分已合并的项目。
- 同一本地目录可作为多个项目的主目录。原项目沿用路径身份，后建的共享项目使用 `local-project:<组 UUID>` 作为 `projects.path`，会话继续关联 `projects.id`，不改 schema。项目组、工作区、项目列表和会话摘要通过可选 `projectKey` 返回独立身份，`primaryPath`、`path`、`projectPath` 仍返回真实目录。已分配的键不因其他项目删除而改变。旧版客户端无法区分同目录项目，创建共享项目后请勿用旧版编辑或删除这些项目。
- 选择工作区、创建或移动会话、删除项目传 `projectKey`，缺省时沿用路径。只传路径优先匹配原项目，其次匹配唯一副目录归属；不按列表顺序选择共享项目。临时目录和 worktree 不继承其他项目的副目录。项目记忆和附加指令按组读取、按同步逻辑 ID 映射；磁盘上的 `AGENTS.md` 和 Git 工作区仍共享。
- `projects.remove` 默认只删除指定身份的记录，`deleteGroup: true` 同时清理独占副目录。桌面端按 `removedPaths` 返回的身份键清理，不删除用户工作目录或同目录其他项目。
- `project.group.context` 继续支持按路径查询，会话运行时按 `sessionId` 查询以区分项目会话和使用相同目录的临时会话。旧调用仍受支持期间保留按路径查询。已静态核对调用链并补充旧项目升级和清空断言。

### COMPAT-025：通用插件引用与旧浏览器引用并存

通用插件引用使用独立的三行正文块，旧 `[浏览器引用:…]` 仍按原格式读写。旧宿主可看到引用原文。引用通过已有正文、草稿和视图定位通路保存与打开，数据库和协议版本保持不变。格式与兼容边界见 [PLUGIN-EMBEDDING.md](PLUGIN-EMBEDDING.md)。

## 已移除记录

以下四项已于 2026-11-14 落实清理；移除提交为本台账首次入库的提交，可通过 `git log --diff-filter=A -- docs/COMPATIBILITY.md` 查询。静态核对覆盖 6 个 TypeScript 文件、2 个 Rust 文件、38 处相对导入和 `git diff --check`，未运行测试、类型检查或构建。

### COMPAT-006：像素字号 `fontSize` 转换

- **来源与替代**：2026-09-08 的 `a69924cdd` 引入像素字号，同日 `d0ec740e8` 改为 `fontScale`。旧类型注释称未发布字段，具体首次发布版本未另行核实。
- **清理与影响**：移除 `fontScaleFromLegacyFontSize`、旧字段声明及界面依赖；[字号读取](../packages/shared/src/font-size.ts)只读取 `fontScale`。仅有旧 `fontSize` 的配置使用默认比例 1，现有 `fontScale` 保持原来的归一和数值范围。
- **验证依据**：源码引用检查、语法解析和 diff 核对通过；[字号断言](../packages/shared/src/font-size.test.ts)已调整，未执行。最近复核 2026-11-14。

### COMPAT-007：全局 `contextCompaction` 死设置

- **来源与替代**：旧声明可追溯到 2026-09-12 的 `b0f7baa09` 类型拆分节点，最早引入及停止生效版本待核实。清理前已标注为不再读取，现行压缩预算使用运行时和模型配置。
- **清理与影响**：移除 [AppSettings 声明](../packages/shared/src/types/settings.ts)和[宿主两处默认输出](../crates/host-core/src/rpc/mod.rs)。已保存的残留键继续作为未知字段留在原数据中，不再补发无效默认值；仍有用途的 `ContextCompactionSettings` 类型和运行时构造参数保留。
- **验证依据**：核对设置归一对未知字段的处理、旧字段读取引用、TS／Rust 语法和 diff，均无异常；未运行设置接口或压缩测试。最近复核 2026-11-14。

### COMPAT-008：`ContextWindowSource` 类型别名

- **来源与替代**：2026-09-27 的 `76ae6a9e1` 保留旧名称，现行类型为 `ModelLimitSource`。
- **清理与影响**：[模型类型](../packages/shared/src/types/models.ts)内部直接使用 `ModelLimitSource`，移除只剩内部引用的旧别名；持久化字段名和取值不变。
- **验证依据**：源码引用检索及 TS 语法解析通过，未运行类型检查。最近复核 2026-11-14。

### COMPAT-009：`PlanProposalStatus` 类型别名

- **来源与替代**：旧声明可追溯到 2026-09-12 的 `b0f7baa09` 类型拆分节点，原始引入版本待核实；现行类型为 `PlanApprovalStatus`。
- **清理与影响**：[Plan 类型](../packages/shared/src/types/plans.ts)直接使用 `PlanApprovalStatus`，删除旧别名；审批状态取值和历史记录格式不变。
- **验证依据**：源码引用检索及 TS 语法解析通过，未运行类型检查。最近复核 2026-11-14。

### COMPAT-014：计划审批本地权限偏好

- **来源与替代**：上游 `cd6dbc00b` 引入的 `pi.desktop.planApprovalMode` 本地存储偏好在 `7a7827727` 中由所属会话的实际权限／全局默认权限替代，本轮同步采用。旧键不迁移、不再读取，也不主动删除。
- **入口与断言**：[审批默认值](../apps/desktop/src/lib/plan-approval-preferences.ts)、[审批卡接线](../apps/desktop/src/components/PlanApprovalBar.tsx)、[权限断言](../apps/desktop/test/plan-approval-permission.test.mjs)。
- **行为与结论**：会话明确权限优先，继承权限采用当前全局设置，缺省回退 ask；用户仍可在审批时选择权限。避免另一会话记住的审批偏好覆盖用户当前权限。属于现行路径替换，旧读取逻辑已移除并保留本结论；源码静态核对及语法检查通过，未执行审批测试或界面验证。最近复核 2026-11-17。

### COMPAT-019：旧聊天设置、技能文本与 Anthropic 模型绑定

- **来源**：上游 `2857aee13`、#2593、`59216f5f2`。此前的设置、草稿与模型配置可以缺少相应可选字段。
- 桌面固定显示思考和对话拓扑，旧侧栏、流式显示、内嵌可视化和折叠偏好在新版中失效。旧配置可直接使用，无需数据库迁移。
- 输入框继续将旧纯文本技能命令和新技能节点序列化为 `/skill:<id>`。模型绑定缺少回放选项时沿用原请求行为，显式值随模型配置读写。见[输入序列化](../packages/shared/src/composer-trigger.ts)和[模型绑定](../crates/host-core/src/providers/model.rs)。

### COMPAT-020：子代理旧执行记录的模型调用次数

- **来源**：`e62f21b42` 及更早的记录只有累计 `turns`，可能缺少单次执行的 `executionTurns`。
- 2026-12-02 随输入框子代理状态栏移除其专用计数回退。历史执行记录保留原始数据。

### COMPAT-021：工具参数别名及旧转录中的路径

- **来源**：上游 #2642（`ad1554774`）延续工具参数别名支持。旧调用可同时携带不同值，执行时优先采用规范参数，其次按兼容别名顺序取值。
- **当前路径**：[参数校验](../packages/agent-runtime/src/tool-param-aliases.ts)继续接受单个别名和同值写法。不同值的当前调用返回 `INVALID_ARGUMENT`，重试时传一个规范参数即可。[转录压缩](../packages/agent-runtime/src/pi-runtime-compaction-plan.ts)沿原顺序读取已执行的历史记录。
- **复核与移除条件**：已静态核对执行入口、压缩路径及回归用例。确认受支持模型可以稳定使用规范参数，且旧转录仍可完整读取后，再评估收窄别名范围。

### COMPAT-022：模型媒体传输与 Base64 单文件上限

模型绑定沿用 `videoTransport`，缺省为 `base64`。旧 `provider-file` 按未设置读取，不再使用厂商文件 ID，也不会自动改传公网。`url` 在 Gemini 用于音视频，在 Chat Completions 仅用于视频，Chat 音频仍使用 Base64。

Responses 新增可选的 `imageTransport`（`base64` / `url`）和 `audioTransport`。两者缺省均为 `base64`，不继承 `videoTransport`，无需迁移旧数据或修改 schema。音频的 `base64` 使用 `audio_url` Data URI，`data-format` 使用 `input_audio` 对象；仅对支持音频外链的网关显式选择 `url`。同步含新字段的配置需要接收端支持这些字段。

普通 Responses 的主会话可在供应商设置统一选择 `responsesTransport`，随模型绑定保存。旧配置缺省仍走 HTTP SSE；`auto` 在握手失败且未发送请求时回落 HTTP，`websocket` 不回落。续接状态只保存在当前连接，历史消息仍完整保存；旧用量记录没有 `modelCall.responsesTransfer` 时不展示传输统计。同步开启 WebSocket 的配置需要接收端识别新字段，无需数据库迁移。

`responsesWsIdleMinutes` 随绑定保存，缺省时 WS 空闲保留 30 分钟（旧版固定 5 分钟），`0` 表示不因空闲主动断开。仅影响客户端释放连接的时机，不改变 HTTP 或上游超时。

录音 WAV 与普通音频使用同一能力和传输设置。显式选用音频外链（含 Gemini 共用的音视频外链）时，录音也会上传至已配置的文件托管。旧检查点的 `voice` 标记不再影响发送。

`maxInlineAudioMB`、`maxInlineVideoMB` 按原始单文件大小计算（1 MB = 1,000,000 字节），未配置的旧模型也使用 10/20 MB 默认值。URL 回退到 Base64 时同样生效。通过 SSH 同步自定义上限时，接收端须支持这两个字段。

### COMPAT-023　数据库 schema 33→36

沿用上游 `5145ff846`、`5ad6880f7`、`917bfc92b` 的迁移。`crates/host-core/src/db/repositories.rs` 按 `user_version` 顺序调用各步，每步先备份、再用事务升级。34 新增端点报告的模型窗口，旧记录保留已有窗口值，来源未知。35 为旧排队项回填入队时的权限上限，已完成的轮次保留原值。36 为每条历史完成回报建立同 ID 的单成员批次，保留投递身份，新回报才参与合批。新库直接初始化到 36，protocol 为 11。

旧安装包回退须使用升级前的业务目录备份，并另存升级后新增的记录。支持旧库跨版本升级期间保留此迁移链。断言见 `db::model_discovery_migration`、`db::turn_permission_ceiling_migration` 和 `session_collaboration::tests::completion_batches`。

### COMPAT-024：Litterbox 单站配置扩展为公网托管链

`fileHosting` 新增总开关、有序 `hosts`、`cacheHours` 和站点公开参数，旧 `litterbox.enabled/expiration` 继续可读。总开关优先取新 `enabled`，缺失时沿用旧开关，缺省关闭；未保存过平台列表时采用 tfLink → Litterbox → uguu.se → tmpfiles.org → 图床小镇 → uguu.me → qurl.sh，开启后按此顺序回退。原 Litterbox 有效期保留。图床小镇需要本机配置 Token，tfLink 支持匿名或成对填写用户 ID 与 Token。

读取或导入旧五站、六站列表时移除 storage.to，保留其余平台的顺序与开关，在队尾追加 uguu.me 和 qurl.sh。仅当保留的平台中有已启用项时，两个新站才默认启用。原 `uguu` 标识仍指向 uguu.se。新配置按七站保存。

普通设置只保存公开参数；Token 使用既有 Host 密钥存储，不随托管设置导出。旧文件局部导入合并当前托管配置，缺失项保留。公网链接缓存仍为上传进程内缓存，重启清空；配置变化、凭据变化和清缓存均不会复用对应旧链接。

入口为 `packages/shared/src/file-hosting.ts`、`config-transfer-settings.ts`、`packages/agent-runtime/src/public-file-hosting.ts` 和桌面设置卡片。保留旧字段直至不再支持旧托管配置导入；无数据库迁移。新增配置与回退回归用例，本轮仅做相关静态检查，未运行测试、构建或真实上传。

### COMPAT-026　长会话恢复与 Pi 1.8

桌面、sidecar 和 host-core 随同一版本部署。运行时通过 `session.restoreContext` 分页读取已有转录，远程会话历史通过 `session.historyPage` 分页。旧调用方可继续使用 `session.get`。缺失压缩锚点时恢复完整可读历史。沿用转录格式 2、schema 36 和 protocol 11。
历史工具调用按稳定的对象键顺序投递，数组顺序不变。Responses 搜索回放只投递接口接受的字段；普通和 Codex Responses 回放时，`tool-call-dedupe.ts` 将超过 64 字符的 `call_id` 按完整 ID 映射为短 ID，调用与结果同步替换，保留 `item_id`。仅修改请求副本，不改写转录或界面引用。

OpenRouter 生图模型使用 Pi 1.8 目录标明的接口，目录外的自定义 OpenRouter 模型沿用聊天接口。已有模型绑定和端点配置可继续使用。原生 Pi 会话采用 SDK 的身份请求头，旧 `enableInstallTelemetry` 设置不再控制该标识。

### COMPAT-029　可选插件字段与 MCP 恢复

- 插件后台任务（保留，2026-12-15，基线 `c968845dc`）：`plugin-tasks-v1.json` 无 `mode` 的记录和 `trackTask(key)` 继续轮询；只有显式 `mode: 'event'` 使用通知、恢复和回合交接。旧插件无需迁移，存量任务及旧调用全部退出前不移除。`chat.turn` 为新贡献位置，不改变 `subagent.supervision`；旧宿主无法解析新位置时使用无此贡献的旧包。见[接入契约](PLUGIN-EMBEDDING.md)、[调度实现](../apps/desktop/electron/main/runtime/plugin-tasks.ts)和[兼容断言](../apps/desktop/test/plugin-tasks.test.mjs)。

- MCP 子代理旧执行器没有 `canFallbackBeforeStart` 回执；宿主仍可派单和读取终态，但不把普通失败当作「未开工」重派。模型标识和备选配置格式未变，不需要迁移。

插件模型未声明 `supportsReasoningEffort` 时保持宿主原有判断。文件管理器能接收带标识和不带标识的打开请求：新宿主同一请求只处理一次，旧宿主仍按连续路径去重，不丢失文档草稿。

2026-12-27：思考等级缺省或不受支持时使用 `omit`（不发思考参数），压缩和新建协作会话不再默认继承来源会话。协作调用仍接受原有等级，不支持的等级返回 `omit`。已保存的会话偏好不改写，显式 `off` 仅在模型支持时生效，无需迁移。

有状态 HTTP MCP 的会话过期后可重新握手、发现工具；不能确认是否执行的工具调用仍返回失败，不自动重放。已有配置不需迁移。
