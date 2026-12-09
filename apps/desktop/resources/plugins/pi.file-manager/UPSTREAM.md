# 内置文件管理器来源

| 项目 | 值 |
| --- | --- |
| 插件仓库 | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| 插件源码提交 | `f60a62b04e43223ad6cf99141205c0e0df1d9fee` |
| Desktop 来源 | `c6e5fa71f`（#2817）中的预构建视图 |
| 内置版本 | `0.14.0-pi.1` |
| 许可 | MIT，PDF.js 附带独立许可 |

## 本地适配

- 0.14.0 增加活动栏、提交历史上下文卡、Markdown 外链和 Git 同步状态，支持普通 `.env` 文件编辑，原有凭据排除项不变。上下文卡声明 `ui.contextCards`，外链使用宿主的 `shell.openExternal`。
- 视图已含目录定位和打开请求标识，重建视图前应用 `patches/file-manager-directory-location.patch` 与 `patches/file-manager-open-request.patch`；保留两种主题的查找/跳行样式及 `composer.addFileLines` 文件行引用桥。
- 文件树仅在真实用户拖动时同步登记当前绝对路径；宿主登记成功才允许拖入聊天，桥失败仍可在树内移动。更新视图资产时需保留这些检查，以及对工作区、根路径的绝对路径检查。
- `main.js` 保留按请求注入的 `AsyncLocalStorage` 作用域。普通项目、独立临时目录和 worktree 按有效目录解析；每个根分别维护文件监听、搜索游标、SQLite 句柄和自写抑制。SSH 保持只读走宿主接口，不调用本地 Git；局域网远控沿用 `FilesTab`。
- 保留 CommonJS、文件名合法性校验及 Git 超时立即返回；`patches/file-manager-runtime.patch` 记录 Desktop 运行时补丁。再更新时移植本 fork 的作用域与按根监听改动，不整包替换。

## 文件校验值

| 文件 | 字节数 | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 38926 | `642fc84fcbd8b4ca3c96d5dd53a51f951c8053f22ed1a0fa78b2c0cc99c6094a` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 45557 | `f80a5a1c99ef5388758dc702a8f178dabdc2f0dab0a627fbb3c42d7becd45a07` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 8916 | `02e51c58144dde8152b26737421fcb1d7124dbe71dfa4d0b40a7a8906f1f0f4d` |
| `git-sync.js` | 21840 | `af4a43da4fe9cb9636d4c0739e27c401f15a9bbba8ea552b6e13bf20767c30cf` |
| `main.js` | 158259 | `dd50e1d856684ff3e6a12933c01d43bc0ce6c99ff6c2603d66530b5284f082ce` |
| `manifest.json` | 4829 | `1f356880ea94a0daa2f7f7bafdb5f9a8d7e35c32d8748b63299dfca59e28c3f0` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4150 | `aa8526fcf30220f58f21b278fc2736de9a1d2abedab9d320462a936add77b79c` |
| `views/assets/index.js` | 6700732 | `1f6c08b67b35ff7edd526ca7cecca9427df6eb1bf7018cce95156c7165fe638e` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/index.html` | 345 | `771fd3d8afdea7fca75ed1f1918c1ce93ad1c87babdb321cfb85e910465cd2c1` |
