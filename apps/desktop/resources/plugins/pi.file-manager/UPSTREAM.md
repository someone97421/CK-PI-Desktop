# Vendored File Manager

Desktop ships the ordinary runtime for `pi.file-manager` with the same ID,
view entry and workspace scope as upstream; the permission set is recorded in
ADR 0348 and the session artifacts ADR. Build and QA files are not shipped.

| Field | Value |
| --- | --- |
| Repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Source tag | None; pinned upstream main commit |
| Source commit | `14bdb838647c3b5821b4d3d85e376579d4f117b4` |
| Bundled version | `0.16.0-pi.3` |
| Distribution | Desktop build from the pinned commit; not a marketplace artifact |
| License | MIT; preserve Desktop's `LICENSE` and bundled PDF.js notices |

This snapshot tracks upstream main through PR #29 (0.16.0), adding Session
artifacts tree/list layouts and the expand-all/collapse-all control, Session
artifacts workbench integration, session directory routing, document-tab menus
and moves, large-list windowing, Git branch graph/history navigation, and
silent workspace-refresh recovery. Existing 0.14.0 behavior is preserved:
CommonMark/GFM Markdown previews, `shell.openExternal` links, editable `.env` /
`.env.*`, session commit-history context card, Composer drag references, Git
changes/history surfaces, and read-only SSH workspaces. Desktop preserves an
already-installed copy at the same or a newer version.

## Desktop differences and rebuild

1. Export the pinned commit as LF files.
2. Replay `patches/file-manager-runtime.patch` on `main.js` for trailing-dot
   rejection (#2184) and immediate Git deadlines (#1731). Then replay
   `patches/file-manager-position-location.patch`, updated for this upstream
   base, for positioned host locations, MIME hints, draft-preserving document
   activation, external documents without a project, superseded root-write
   repair and the isolated host-open/position checks. It includes the combined
   `views-src/package.json` verification chain. Do **not** replay the older
   `file-manager-directory-location.patch`, `file-manager-open-request.patch`,
   `file-manager-markdown-gfm.patch` or `file-manager-session-artifacts.patch`
   patches; their behavior is now upstreamed.
   Replay `patches/file-manager-project-primary.patch` on `main.js` to match
   project requests to the primary root exposed by the view (#3091).
   Set the manifest version to `0.16.0-pi.3`, keep the permission set and
   safety notes, add the `MIT` license field, prepend the Desktop changelog
   entries and keep the English README file-location section.
3. 在仓库根目录和固定上游的 `views-src` 分别按锁文件安装依赖。上游视图源码保持原始状态，不要预先打补丁。使用 Node 24，在本仓库根目录执行 `node packages/document-preview/desktop/build.mjs <上游根目录>`。脚本在临时副本应用定位补丁和桌面适配，运行类型检查与 Vite，生成 `views/assets/index.js` 和许可文件。可传第二个参数指定核对输出目录。禁止手改生成后的 JavaScript。
4. 更新上游时单独合并 `main.js`，保留本地工作区适配、二进制元数据和 `fm.previewRange`，不要用上游打包结果覆盖本地视图、入口、Git 模块或许可证。桌面只处理宿主桥接和原有查看器；Office 解析与交互统一维护在 `packages/document-preview`。改动共享源码后须重建桌面视图和 Cloud Renderer，复跑 `file-manager-preview.test.mjs`、`apps/cloud-server/files/preview.test.mjs` 与共享包测试。
5. Update the checksums and run the bundled plugin, Git deadline, file mutation,
   directory location, positioned-file Electron, host-open, theme, and remote
   regressions against the shipped copy.

The manifest's `safetyNotes` describe session-scoped historical file reads,
including files outside the workspace. Neither grant permits live file reads
by path or arbitrary writes. The host mediates reveal and native Save As.

The position envelope, MIME hints, type-scale tiers, context-card sync,
sidebar docking, upstream GFM Markdown and Session artifacts changes add no
permissions.

## 本地适配

- `views/index.html` 保留 `views/composer-file.js`；拖入聊天沿用上游 `startComposerFileDrag`，右键「插入到对话」通过 `fm.composerFile` 解析。升级时核对 `treeitem`、`data-path`、`data-menu-surface`、`data-item`、`fm-rootchip-name` 及中英「在文件夹中显示」「会话目录」标签。
- `main.js` 用 `workspaceScope` 保留宿主指定的工作区（含空草稿），`requestRoot` 在单次请求内绑定选中根或会话目录。自选临时目录与会话目录并存；按实际根隔离监听、自写抑制与游标，SQLite 按绝对路径缓存，SSH 仍走宿主只读网关。

## Runtime checksums

| File | Bytes | SHA-256 |
| --- | --- | --- |
| `CHANGELOG.md` | 44734 | `d472c3e350dd39b8cb5c1e8a330a81277cf2b2d7605b43dcef140626670be514` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 51729 | `3764039f5e6518f52fac5d9f7d3c722448bb2db08ea132ff81124ab5bf432468` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 17128 | `1c99225cf3d9abb24ec9dbe125c34e7f6df6f0b69533c28331a4bac395ea8154` |
| `git-sync.js` | 22038 | `7d77d52cd75c52c6b5820c01227dd86e4b77c481eaa85988f359aeb91b7fb256` |
| `main.js` | 156319 | `1444f4fac0c315978746414bcc2962a4bf01390c7d92dec980976f2b85dfbe90` |
| `manifest.json` | 6668 | `174ade8d4abab60a7a35197df9343b509ad2e66820c034472d25c657170a24a9` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4092 | `824659ef3bf66a91b80519edf33c4d4b6c6df7055083e683750783c32ea8c484` |
| `views/assets/index.js` | 10423458 | `c036655ecd60006725756fa793b929e52836974f6be83fed662b7208f3925a24` |
| `views/assets/document-LICENSES.txt` | 123088 | `09349c23b23564d632fc96b60542e632580b7cecf67b64d94714ab1b04157858` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/composer-file.js` | 2326 | `68e82a88bc4114b5198f6b9e151c36c90a5159eba06865a4d8e547c83e033c2e` |
| `views/index.html` | 398 | `9bb4d6ef1b81b7895268dc85e719a808b9eb1c304441ec5885acf362d816ec33` |
