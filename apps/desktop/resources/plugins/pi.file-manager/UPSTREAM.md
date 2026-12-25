# Vendored File Manager

Desktop ships the ordinary runtime for `pi.file-manager` with the same ID,
view entry and workspace scope as upstream; the permission set is recorded in
ADR 0348 and the session artifacts ADR. Build and QA files are not shipped.

| Field | Value |
| --- | --- |
| Repository | https://github.com/Tioit-Wang/pi-desktop-plugin-file-manager |
| Source tag | None; pinned upstream main commit |
| Source commit | `14bdb838647c3b5821b4d3d85e376579d4f117b4` |
| Bundled version | `0.16.0-pi.2` |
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
   Set the manifest version to `0.16.0-pi.2`, keep the permission set and
   safety notes, add the `MIT` license field, prepend the Desktop changelog
   entries and keep the English README file-location section.
3. Install from the upstream lockfile and run `pnpm typecheck`, `pnpm build`
   and `pnpm verify` in `views-src`; the chain starts with
   `verify-host-open.mjs` and `verify-position-location.mjs`. Copy `views/`
   from the build, never edit generated JavaScript by hand.
4. Run upstream's `node scripts/prepare-package.mjs`. Copy the runtime files,
   including all three Git modules. Keep Desktop's MIT license and CommonJS
   marker; add the license field and Desktop changelog prefix to the manifest.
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
| `CHANGELOG.md` | 44425 | `f28f76ba494bccc2f849dfdbe7cf091040badee3c33217183ac0ddb491bca7c9` |
| `LICENSE` | 1067 | `ebaec3ae096498a39f6b86e3ac8017e39818fb5aaff80b452349f94bc275ec0d` |
| `README.md` | 53149 | `9875f316cb79e0e512f1d4a3c39d005098f939caa81f5bf1417d16251542f0f0` |
| `git-batch.js` | 2229 | `6fa41b09313a2e7c2140ad6c2dabfc356b5ba8a6392069a410fbb9268e5f4107` |
| `git-history.js` | 17128 | `1c99225cf3d9abb24ec9dbe125c34e7f6df6f0b69533c28331a4bac395ea8154` |
| `git-sync.js` | 22038 | `7d77d52cd75c52c6b5820c01227dd86e4b77c481eaa85988f359aeb91b7fb256` |
| `main.js` | 168454 | `79c752cba4f89f6cebf82a7279d463dc63af9052d4b8dde528487fc077f50ca8` |
| `manifest.json` | 6438 | `321d72cb3d98963d7f7380197c96e8b72e0a2d7258ae0f23482c8054814ac19e` |
| `package.json` | 25 | `8005a3491db7d92f36ac66369861589f9c47123d3a7c71e643fc2c06168cd45a` |
| `remote-workspace.js` | 4092 | `824659ef3bf66a91b80519edf33c4d4b6c6df7055083e683750783c32ea8c484` |
| `views/assets/index.js` | 6934382 | `0e8d4fe3491f522c289a91184711878119f63a39d712e74ab75f6ac20841d2de` |
| `views/assets/pdfjs-LICENSES.txt` | 61789 | `a8b04e2e9022721482079ee5c85b9f05ae129e6a2cfd59ea67f2629a3fc23640` |
| `views/composer-file.js` | 2287 | `63dbed15427c67438de8cea8f350d65a5cac0913a9a82028149159a82e895591` |
| `views/index.html` | 398 | `9bb4d6ef1b81b7895268dc85e719a808b9eb1c304441ec5885acf362d816ec33` |
