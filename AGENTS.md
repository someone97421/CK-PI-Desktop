# AGENTS.md

这是 `someone97421/CK-PI-Desktop` —— PI-Desktop 的**个人 fork**，自用魔改，纯 vibe。
不是给原项目（`vastsa/PI-Desktop`）做贡献的地方。上游 spec / ADR / 交付流程文档已归档在 `docs/archive/`，只当字典，不用遵守。

## 底线（只有这 7 条）

1. **不往上游去。** 不给原仓库或任何其他上游仓库提 issue / PR / review，不新增 `upstream` 远端，不往本 fork 以外推。`origin` 就是本 fork。
2. **不泄密。** API key、token、密码、凭据、私人数据不进仓库；提交前扫一眼 diff。
3. **别把数据搞坏。** 动数据库或持久化格式时，要么兼容旧数据，要么说清楚怎么迁移；涉及旧数据/旧接口兼容逻辑变更时，同步更新 [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)。
4. **自用便利优先。** 按用户授权放开操作限制；新增或加严限制前说明影响，由用户决定。
5. **提交信息用中文。** 格式随意，`type(scope): 说明` 就行，别写 `update` 这种废话。
6. **如实说。** 没跑的测试就说没跑，别把“应该没问题”说成“验证过了”。
7. **大破坏先问一句。** 删掉还在用的东西、改公共接口、改动数据格式之前先确认一下。

## 其余全自由

- 不需要写 spec、ADR、E2E 文档、change checklist。
- 不需要开分支或 worktree，直接改。
- 不需要维护进度表（`docs/PROGRESS.md` 和 `docs/DECISIONS.md` 留着，用不用随你）。
- 默认不运行测试、全量构建或启动服务；按用户要求验证时只覆盖相关部分并如实报结果。

**Harness 规则维护**：修改应用内智能体使用的提示词、工具说明或行为规则时，优先删除、改写、合并已有表述，以简洁的通用原则表达意图，禁止罗列场景或堆叠补丁。这类应用内规则调整须先输出 diff 供用户确认，确认后再落盘；仓库开发约定按用户授权直接维护。

## 关键红线速览

- **品牌身份**：中文名 **这是一个助手**，英文名 `this-is-a-agent`，配置源 `app-branding.json`，唯一图标源 `ico.png`（用 `python scripts/make-icon.py` 派生）。界面只维护 `zh-CN` 与 `en`。
- **数据与互操作**：默认业务目录 `~/.pi-desktop` 与原版共用，默认目录单实例锁临时沿用原版 `PI-Desktop` 路径是有意保留的互操作边界，勿改。当前 schema 46 / protocol 11。
- **版本与构建**：统一走 `scripts/build.mjs`（北京时间日期版本）；`packages/shared/src/app-build.ts` 为生成文件禁止手改；构建产生的版本文件改动不自动提交。发布时线上匹配不到构建机且本机能构建目标架构，直接用同一源码提交和构建时间在本机打包，校验后上传，不反复排队。
- **远控插件**：修改 `plugins/lan-remote-control` 提交前先跑 `npm --prefix plugins/lan-remote-control run pack`，随源码提交最新 `.piplug` 并清理旧包。
- **Cloud / 桌面边界**：涉及云端、共享宿主或跨端插件时先读 [F011](docs/CLOUD-DECISIONS.md)。Cloud 新增独立无头宿主，不改桌面默认体验、原生能力、现有远控或打包依赖。共用业务只实现一次，差异收在宿主适配层；插件按能力适配，不移植桌宠、原生 CUA、Blender 等桌面专属能力。共享改动须覆盖原桌面路径，不能验证时明确标注；改变桌面行为须另行确认。

## 按需查阅文档

- **产品身份细则、构建产物保留、远控插件约定、上游同步保留项与固定同步流程**：[docs/FORK-BOUNDARIES.md](docs/FORK-BOUNDARIES.md)（说“同步上游，保留我的定制”或涉及上述范围时先读此文件及 [docs/UPSTREAM-SYNC.md](docs/UPSTREAM-SYNC.md)）
- **兼容层台账**：[docs/COMPATIBILITY.md](docs/COMPATIBILITY.md)
- **发布更新简介**：[docs/RELEASE-NOTES.md](docs/RELEASE-NOTES.md)

## 环境速查

```bash
pnpm install            # 首次需要，且会顺带修好 pnpm-lock.yaml
pnpm build              # 同一次构建时间下编译 JS 和 host
pnpm dev
pnpm --filter @pi-desktop/desktop dist:win
```

移除与主检出共享 `node_modules` 的开发 worktree 前，检查各工作区 `.bin` 中的 pnpm 命令入口，若仍引用待移除目录则先修回主检出路径。
