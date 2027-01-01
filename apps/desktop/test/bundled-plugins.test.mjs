import { readStoreSourceSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { BUILTIN_PLUGIN_SOURCES } from "../../../scripts/prepare-builtin-plugins.mjs";

/** 内置第三方插件通过公共扩展接口运行，来源与本地适配由 UPSTREAM.md 记录。 */

const read = (path) => readFileSync(resolve(path), "utf8");
const FILE_MANAGER = "resources/plugins/pi.file-manager";
const manifest = JSON.parse(read(`${FILE_MANAGER}/manifest.json`));
const view = read(`${FILE_MANAGER}/views/index.html`);
const viewBundle = read(`${FILE_MANAGER}/views/assets/index.js`);
const upstream = read(`${FILE_MANAGER}/UPSTREAM.md`);
const panelSource = read("src/components/workpanel/WorkPanel.tsx");
const hostProcessSource = read("electron/main/host-process.ts");
const packageJson = JSON.parse(read("package.json"));

test("the file view ships as an ordinary plugin, not a privileged one", () => {
  assert.equal(manifest.id, "pi.file-manager");
  assert.deepEqual(manifest.contributes.views.map((v) => v.id), ["manager"]);
  // Exactly the permissions a third party would have to declare for the same
  // capability — nothing host-only. `ui.contextCards` and `shell.openExternal`
  // arrived with the 0.14.0 re-vendor (ADR 0348); the host still gates and
  // re-validates both.
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ["fs.read", "session.artifacts.preview", "session.artifacts.read", "shell.openExternal", "ui.contextCards", "ui.view"],
  );
  // The context-card contribution only exists because the permission is
  // declared, so the two cannot drift apart.
  assert.equal(manifest.contributes.contextCards.length, 1);
  assert.equal(manifest.contributes.contextCards[0].id, "history");
  assert.equal(manifest.fs.read.root, "workspace");
  assert.deepEqual(manifest.fs.read.scope, ["**"]);
  // A localized title, because the panel menu shows it to the user.
  assert.equal(typeof manifest.contributes.views[0].title.en, "string");
  assert.equal(typeof manifest.contributes.views[0].title["zh-CN"], "string");
  // Vendored from an MIT-licensed repository, so the license travels with it.
  assert.equal(manifest.license, "MIT");
  assert.ok(existsSync(resolve(`${FILE_MANAGER}/LICENSE`)));
});

test("the file view is a sandboxed page over the public bridge", () => {
  // The two host-mediated actions, and the plugin's own panel channels. All of
  // them are public SDK surface: the page can reach nothing else.
  for (const channel of ["fs.openDefault", "fs.reveal", "fm.read", "fm.write"]) {
    assert.ok(
      viewBundle.includes(channel),
      `expected the view to call ${channel} over the bridge`,
    );
  }
  assert.match(viewBundle, /pluginBridge/);
  // No Node, no Electron, no host internals: it is a sandboxed page.
  assert.doesNotMatch(view, /require\(|import\s+.*from\s+["']node:|ipcRenderer/);
  assert.doesNotMatch(viewBundle, /require\(|ipcRenderer/);
  // The titlebar height is read, not hard-coded, so the same file also works
  // in a detached panel window.
  assert.match(viewBundle, /var\(--pi-plugin-titlebar-height, 0px\)/);
  assert.match(view, /meta name="pi-plugin-chrome" content="v2"/);
});

test("the file manager search panel remains readable in both themes", () => {
  const fields = viewBundle.match(/\.cm-editor \.cm-panel:is\(\.cm-search,\s*\.cm-dialog\) \.cm-textfield\{([^}]+)\}/)?.[1];
  const buttons = viewBundle.match(/\.cm-editor \.cm-panel:is\(\.cm-search,\s*\.cm-dialog\) \.cm-button\{([^}]+)\}/)?.[1];
  assert.ok(fields?.includes("background:var(--surface)"));
  assert.ok(fields?.includes("color:var(--fg)"));
  assert.ok(fields?.includes("caret-color:var(--fg)"));
  assert.ok(buttons?.includes("background:var(--surface-hover)"));
  assert.ok(buttons?.includes("color:var(--fg)"));
});

test("the vendored copy stays traceable to its pinned upstream commit and Desktop patches", () => {
  assert.match(upstream, /github\.com\/Tioit-Wang\/pi-desktop-plugin-file-manager/);
  assert.match(upstream, /Source commit \| `14bdb838647c3b5821b4d3d85e376579d4f117b4`/);
  assert.match(upstream, /Bundled version \| `0\.16\.0-pi\.3`/);
  assert.equal(manifest.version, "0.16.0-pi.3");
  assert.ok(viewBundle.includes("fm.previewRange"));
  for (const channel of ["session.artifacts.list", "session.artifacts.preview", "session:artifactsChanged"]) {
    assert.ok(viewBundle.includes(channel), channel);
  }
  for (const marker of ["art-layout-switch", "artifactTreeView", "artifactListView"]) {
    assert.ok(viewBundle.includes(marker), marker);
  }
  // Every upstream or locally rebuilt file hashes to its recorded value.
  for (const file of [
    "main.js",
    "git-batch.js",
    "git-history.js",
    "git-sync.js",
    "remote-workspace.js",
    "README.md",
    "CHANGELOG.md",
    "views/index.html",
    "views/composer-file.js",
    "views/assets/index.js",
    "views/assets/pdfjs-LICENSES.txt",
    "views/assets/document-LICENSES.txt",
    "manifest.json",
    "LICENSE",
    "package.json",
  ]) {
    const hash = createHash("sha256")
      .update(readFileSync(resolve(`${FILE_MANAGER}/${file}`)))
      .digest("hex");
    assert.ok(
      upstream.includes(hash),
      `expected UPSTREAM.md to record the ${file} checksum`,
    );
  }
});

test("the host no longer bundles the old Files plugin", () => {
  // Its view is what this plugin replaced. host-core drops the stale registry
  // row through `drop_missing_builtin` on the first launch after the swap.
  assert.equal(existsSync(resolve("resources/plugins/pi.files")), false);
});

test("the host no longer offers Files or Browser as built-in tools", () => {
  assert.doesNotMatch(panelSource, /const HEADER_TOOLS/);
  assert.doesNotMatch(panelSource, /kind: "browser"/);
  assert.doesNotMatch(panelSource, /kind: "terminal"/);
  // Review and file remain artifact/resource surfaces the conversation opens.
  assert.match(panelSource, /activeTab\?\.kind === "file"/);
  assert.match(panelSource, /activeTab\?\.kind === "review"/);
});

test("Review opens only from an explicit user action", () => {
  // The New launcher row and the viewport-fixed toggle are the only ways in,
  // so a workspace edit can no longer reveal or activate Review by itself.
  const storeSource = readStoreSourceSync();
  assert.doesNotMatch(storeSource, /shouldOpenReviewArtifact/);
  assert.doesNotMatch(storeSource, /toolWorkPanelTab\("review"\)/);
  assert.match(panelSource, /toolWorkPanelTab\("review"\)/);
});

test("Browser ships as an ordinary plugin over the public CDP API", () => {
  const browserManifest = JSON.parse(read("resources/plugins/pi.browser/manifest.json"));
  const browserMain = read("resources/plugins/pi.browser/main.js");
  const browserView = read("resources/plugins/pi.browser/views/browser.html");
  assert.equal(browserManifest.id, "pi.browser");
  assert.deepEqual(browserManifest.contributes.views.map((v) => v.id), ["browser"]);
  assert.deepEqual(
    [...browserManifest.permissions].sort(),
    ["agent.tool.register", "browser.cdp", "ui.view"],
  );
  assert.equal(typeof browserManifest.contributes.views[0].title.en, "string");
  assert.equal(typeof browserManifest.contributes.views[0].title["zh-CN"], "string");
  assert.match(browserMain, /pi\.agent\.registerTool/);
  assert.match(browserMain, /pi\.browser\.(navigate|snapshot|cdp)/);
  assert.match(browserView, /pluginBridge/);
  assert.match(browserView, /browser\.setBounds/);
  assert.doesNotMatch(browserView, /require\(|ipcRenderer|webview/);
});

test("Browser declares plan-safe actions for Plan-mode URL inspection (ADR 0211)", () => {
  const browserMain = read("resources/plugins/pi.browser/main.js");
  // The planSafeActions list must be declared on the registered tool.
  assert.match(browserMain, /planSafeActions\s*:\s*PLAN_SAFE_ACTIONS/);
  // The list itself must declare the four read-only actions the user needs.
  assert.match(
    browserMain,
    /PLAN_SAFE_ACTIONS\s*=\s*\[\s*"navigate"\s*,\s*"snapshot"\s*,\s*"screenshot"\s*,\s*"console"\s*\]/,
  );
  // The mutating actions must NOT appear in PLAN_SAFE_ACTIONS, otherwise
  // Plan mode would be able to click/fill/evaluate arbitrary pages.
  const planSafeMatch = browserMain.match(/PLAN_SAFE_ACTIONS\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(planSafeMatch, "PLAN_SAFE_ACTIONS array must exist");
  for (const unsafe of ["click", "fill", "evaluate", "cdp"]) {
    assert.doesNotMatch(
      planSafeMatch[1],
      new RegExp('"' + unsafe + '"'),
      `mutating action ${unsafe} must not appear in PLAN_SAFE_ACTIONS`,
    );
  }
});


test("Advisor is temporarily not bundled", () => {
  assert.equal(existsSync(resolve("resources/plugins/pi.advisor")), false);
});

test("bundled plugins are packaged and located at runtime", () => {
  assert.ok(
    packageJson.build.extraResources.some(
      (entry) => entry.from === "resources/plugins" && entry.to === "plugins",
    ),
    "resources/plugins must be copied outside the asar",
  );
  // host-core cannot know whether it runs from resources/ or a checkout, so
  // Electron resolves the directory and hands it over.
  assert.match(hostProcessSource, /function resolveBuiltinPluginsDir\(\)/);
  assert.match(hostProcessSource, /PI_DESKTOP_BUILTIN_PLUGINS_DIR/);
  assert.match(hostProcessSource, /join\(process\.resourcesPath \|\| "", "plugins"\)/);
});

test("内置插件保留各自 ID 和完整资源，浏览器连接默认启用", () => {
  assert.deepEqual(BUILTIN_PLUGIN_SOURCES.map((plugin) => plugin.id), [
    "net.aiuo.session-title", "local.lan-remote-control", "local.codex-pet", "ck.follow-up",
    "local.antigravity-cli-subagent", "local.canvas-bridge", "local.blender-bridge",
  ]);
  for (const plugin of BUILTIN_PLUGIN_SOURCES) {
    const source = resolve("../../plugins", plugin.directory);
    const manifest = JSON.parse(read(`${source}/manifest.json`));
    assert.equal(manifest.id, plugin.id);
    assert.equal(manifest.enabledByDefault, plugin.enabledByDefault);
    assert.equal(manifest.enabledByDefault, plugin.id === "local.lan-remote-control");
    for (const file of [manifest.main, ...plugin.assets, ...plugin.browserEntries]) {
      assert.ok(existsSync(resolve(source, file)), `${plugin.id} 缺少 ${file}`);
    }
  }
  const canvas = BUILTIN_PLUGIN_SOURCES.find(({ id }) => id === "local.canvas-bridge");
  assert.ok(canvas.assets.includes("panel"));
  assert.ok(existsSync(resolve("../../plugins", canvas.directory, "panel/index.html")));
  const build = read("../../scripts/build.mjs");
  const preparation = build.indexOf("await prepareBuiltinPlugins(root)");
  assert.ok(preparation > 0);
  assert.ok(preparation < build.indexOf('if (mode === "dev")'));
  assert.ok(preparation < build.indexOf("await vite()"));
});

test("Antigravity 子代理只随包分发所需的运行文件", () => {
  const plugin = BUILTIN_PLUGIN_SOURCES.find(({ id }) => id === "local.antigravity-cli-subagent");
  assert.equal(plugin.enabledByDefault, false);
  assert.deepEqual([...plugin.assets].sort(), [
    "agy.js", "mcp-server.js", "renderer/index.html", "renderer/panel.css", "renderer/panel.js", "report-settings.js",
  ]);
});

test("Blender 桥接在 Windows 和 Apple 芯片 Mac 内置，按平台分发窗口组件与 MCP 入口", () => {
  const plugin = BUILTIN_PLUGIN_SOURCES.find(({ id }) => id === "local.blender-bridge");
  const windows = process.platform === "win32";
  assert.equal(plugin.supported, windows || (process.platform === "darwin" && process.arch === "arm64"));
  const source = resolve("../../plugins", plugin.directory);
  const manifest = JSON.parse(read(`${source}/manifest.json`));
  const { contributes } = manifest;
  assert.equal(typeof plugin.prepareNative, "function");
  assert.ok(existsSync(resolve(source, "dock.m")));
  if (windows) plugin.prepareNative(source, null, manifest);
  const server = contributes.mcpServers[0];
  assert.equal(server.command, windows ? "powershell.exe" : "sh");
  assert.equal(server.args.at(-1), windows ? "mcp/launch.ps1" : "mcp/launch.sh");
  assert.deepEqual([...plugin.assets].sort(), [
    "bridge.py", "mcp/blender_bridge.py", server.args.at(-1), "mcp/server.py",
    contributes.views[0].entry, "renderer/panel.js", ...(windows ? ["dock_win.py", "mcp/win_pipe.py"] : []),
  ].sort());
});
