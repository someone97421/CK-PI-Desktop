# 内置文件管理器来源

| 项目 | 值 |
| --- | --- |
| 插件仓库 | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| 插件源码提交 | `f60a62b04e43223ad6cf99141205c0e0df1d9fee` |
| Desktop 来源 | `70f474535`（#2863）的原始预构建视图；不是市场包 |
| 内置版本 | `0.14.0-pi.3` |
| 许可 | MIT，PDF.js 附带独立许可 |

## 本地适配与重建

- `patches/file-manager-position-location.patch` 已包含目录定位、打开请求标识、行列位置、附件 MIME、草稿保留及拖拽适配；重建时用它替代旧的 `file-manager-directory-location.patch` 和 `file-manager-open-request.patch`，不要重复应用。保留两种主题的查找／跳行样式与 `composer.addFileLines` 文件行引用桥。
- 在位置补丁后叠加 `patches/file-manager-markdown-gfm.patch`。保留文件树菜单的「插入到对话」适配（当前预构建视图的 `originalTreeMenu`，重建时在源菜单调用 `fm.composerFile` 并移植 `main.js` 同名处理器）；拖动仍由 `plugin-panel.ts` 与 `file-manager-composer-drag.ts` 处理。
- `main.js` 保留按请求注入的 `AsyncLocalStorage` 作用域。普通项目、独立临时目录和 worktree 按有效目录解析；各根分别维护文件监听、搜索游标、SQLite 句柄与自写抑制。SSH 只读走宿主接口，不调用本地 Git；局域网远控沿用 `FilesTab`。
- 重建时导出固定源码为 LF 文件，应用 `patches/file-manager-runtime.patch` 保留文件名校验与 Git 超时语义，再应用位置补丁并移植上述运行时作用域；使用 `views-src` 的锁文件执行 `pnpm typecheck`、`pnpm build`、`pnpm verify`。运行插件的 `node scripts/prepare-package.mjs`，同步生成的 `views/`、运行时文件及三份 Git 模块，保留 Desktop 的许可证、CommonJS 标志、清单版本及更新记录，更新下表校验值。
- 位置、草稿与 MIME 适配不新增权限；保留 0.14.0 的 `ui.contextCards`、`shell.openExternal` 权限及凭据排除项，普通 `.env` 文件仍可编辑。

## 文件校验值

| 文件 | 字节数 | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 39696 | `6595da143c002245954e74f2c97a09e102ff0f0a499926e4ce114f1c10044794` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 47376 | `c07ff42845bee7ba9ca5973e2487811dc4660878f9a1811b98e9d6c98922522a` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 8916 | `02e51c58144dde8152b26737421fcb1d7124dbe71dfa4d0b40a7a8906f1f0f4d` |
| `git-sync.js` | 21840 | `af4a43da4fe9cb9636d4c0739e27c401f15a9bbba8ea552b6e13bf20767c30cf` |
| `main.js` | 158983 | `891a80ed118614f0503363bc896cc02fefe352579115ff7b06e398977c2375ff` |
| `manifest.json` | 5073 | `02e8d0303077845a452378a62db6f1cc3f0f7248e834ca3cc761bb82d1a3d06c` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4150 | `aa8526fcf30220f58f21b278fc2736de9a1d2abedab9d320462a936add77b79c` |
| `views/assets/index.js` | 6869610 | `0bc8d782e763c51a7d4018244e39202faf8f59bf4cad1a40795a6714c9cf1040` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
