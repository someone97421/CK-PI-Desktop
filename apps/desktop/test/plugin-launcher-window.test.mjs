import { readMainModuleSync } from "./helpers/source-contracts.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const [main, renderer, launcher, styles] = await Promise.all([
  Promise.resolve(
    `${readMainModuleSync("bootstrap/launcher.ts")}\n${readMainModuleSync("bootstrap/window.ts")}\n${readMainModuleSync("bootstrap/startup.ts")}`,
  ),
  readFile(new URL("../src/main.tsx", import.meta.url), "utf8"),
  readFile(new URL("../src/components/PluginLauncher.tsx", import.meta.url), "utf8"),
  readFile(new URL("../src/styles/plugin-launcher.css", import.meta.url), "utf8"),
]);

test("应用内插件启动器使用居中无边框窗口", () => {
  assert.match(main, /screen\.getDisplayNearestPoint\(screen\.getCursorScreenPoint\(\)\)/);
  assert.match(main, /frame: false/);
  assert.match(main, /minimizable: false/);
  assert.match(main, /maximizable: false/);
  assert.match(main, /fullscreenable: false/);
  assert.match(main, /process\.platform === "darwin" \? \{ type: "panel" as const \}/);
  assert.match(main, /input\.code === "Space"[\s\S]*input\.alt/);
  const launcherBinding = main.slice(main.indexOf("function applyPluginLauncherShortcut"), main.indexOf("function applyToggleWindowShortcut"));
  assert.doesNotMatch(launcherBinding, /globalShortcut\.register|keyboard\.setGlobalShortcut/);
  assert.match(main, /keybindingMatchesEvent\(state\.pluginLauncherBinding/);
  assert.match(main, /hasShadow: false/);
  assert.doesNotMatch(styles, /var\(--ds-shadow-dialog\)/);
  assert.match(main, /pluginLauncherBinding === "Alt\+Space"/);
  assert.match(main, /creationPromise: Promise<BrowserWindow> \| null/);
  assert.match(
    main,
    /if \(launcherState\.creationPromise\) return launcherState\.creationPromise/,
  );
  assert.match(main, /function prewarmPluginLauncher\(\): void/);
  assert.ok(
    main.indexOf("prewarmPluginLauncher();") < main.indexOf("await bootBackends();"),
    "launcher warm-up should start before backend boot",
  );
  assert.doesNotMatch(main, /await ensureWindow\(\);\s+prewarmPluginLauncher\(\)/);
  assert.match(main, /window\.show\(\);\s+\/\/ `show\(\)` already activates and focuses a macOS panel\./);
  assert.match(main, /process\.platform !== "darwin"\) \{[\s\S]*window\.focus\(\);[\s\S]*window\.moveTop\(\);/);
  assert.doesNotMatch(main, /process\.platform === "darwin"\) app\.focus\(\{ steal: true \}\)/);
  assert.match(main, /window\.on\("blur"[\s\S]*window\.hide\(\)/);
});

test("launcher never turns the app into a macOS accessory process", () => {
  assert.match(
    main,
    /setVisibleOnAllWorkspaces\(true, \{\s*visibleOnFullScreen: true,\s*skipTransformProcessType: true,\s*\}\)/,
  );
  assert.doesNotMatch(main, /app\.dock\.hide\(\)/);
  assert.doesNotMatch(main, /setActivationPolicy/);
});

test("launcher refreshes settings safely and cleans up subscriptions", () => {
  assert.match(launcher, /let requestId = 0/);
  assert.match(
    launcher,
    /const refreshSettings = async \(\) => \{\s*const currentRequest = \+\+requestId;\s*pendingPatch = \{\};/,
  );
  assert.match(
    launcher,
    /const result = await api\.getSettings\(\);\s*if \(disposed \|\| currentRequest !== requestId\) return;/,
  );
  assert.match(launcher, /settings = \{ \.\.\.result, \.\.\.pendingPatch \};\s*setKeybindings\(settings\.keybindings\);/);
  assert.match(
    launcher,
    /const onShown = \(\) => \{[\s\S]*?void refreshSettings\(\);\s*reset\(\);\s*\}/,
  );
  assert.match(
    launcher,
    /const offSettings = api\.onSettingsChanged\(\(patch\) => \{\s*if \(disposed\) return;[\s\S]*?pendingPatch = \{ \.\.\.pendingPatch, \.\.\.update \};\s*settings = \{ \.\.\.settings, \.\.\.update \};\s*setKeybindings\(settings\.keybindings\);/,
  );
  assert.match(
    launcher,
    /const offShown = api\.onPluginLauncherShown\(onShown\);[\s\S]*?\bonShown\(\);/,
  );
  assert.match(
    launcher,
    /return \(\) => \{\s*disposed = true;\s*offSettings\(\);\s*offShown\(\);\s*mediaQuery\.removeEventListener\("change",/,
  );
});

test("launcher renderer supports keyboard selection and has no window controls", () => {
  assert.match(
    renderer,
    /const PluginLauncher = React\.lazy\(\(\) =>\s*import\("\.\/components\/PluginLauncher"\)\.then\(\(module\) => \(\{\s*default: module\.PluginLauncher,/,
  );
  assert.match(
    renderer,
    /rendererSurface === "plugin-launcher" \? \([\s\S]*?<ErrorBoundary>\s*<PluginLauncher \/>/,
  );
  // An IME composition never opens a tile: Enter confirms the candidate first.
  assert.match(launcher, /event\.nativeEvent\.isComposing/);
  assert.match(launcher, /event\.nativeEvent\.keyCode === 229/);
  // Two-dimensional movement: rows move by the column count, tiles by one.
  assert.match(launcher, /event\.key === "ArrowDown"[\s\S]*moveActive\(LAUNCHER_COLUMNS\)/);
  assert.match(launcher, /event\.key === "ArrowUp"[\s\S]*moveActive\(-LAUNCHER_COLUMNS\)/);
  assert.match(launcher, /event\.key === "ArrowRight"[\s\S]*moveActive\(1\)/);
  assert.match(launcher, /event\.key === "ArrowLeft"[\s\S]*moveActive\(-1\)/);
  assert.match(launcher, /event\.key === "Enter"/);
  assert.match(launcher, /event\.key === "Escape"/);
  // Opening goes through the launcher channels, which can carry a payload.
  assert.match(launcher, /api\.launcherOpenPlugin\(/);
  assert.match(launcher, /api\.launcherOpenApp\(/);
  assert.match(launcher, /formatLauncherShortcut\(/);
  assert.match(launcher, /resolveLauncherBrowseView\(/);
  assert.doesNotMatch(launcher, /platform === "darwin" \? "⌥ Space" : "Alt \+ Space"/);
  assert.match(launcher, /loadPromiseRef/);
  assert.match(launcher, /inputRef\.current\?\.focus\(\)/);
  assert.doesNotMatch(launcher, /requestAnimationFrame\(\(\) => inputRef/);
  assert.doesNotMatch(launcher, /WindowControls|window-controls/);
  assert.match(styles, /html\[data-surface="plugin-launcher"\][\s\S]*background: transparent/);
});

test("launcher uses the shell appearance helpers without changing another window's background", () => {
  assert.match(launcher, /import \{ applyAppearance, resolveAppearance \} from "\.\.\/lib\/appearance"/);
  assert.match(launcher, /root\.dataset\.theme = resolvedTheme;\s*clearAppearance\(\);\s*const appearance = resolveAppearance\(\{ \.\.\.settings, theme: preference \}, resolvedTheme\);/);
  assert.match(launcher, /clearAppearance = applyAppearance\(root, appearance\.tokens\)/);
  assert.match(launcher, /root\.toggleAttribute\("data-appearance-colors", appearance\.colors\)/);
  assert.match(launcher, /root\.toggleAttribute\("data-appearance-typography", appearance\.typography\)/);
  assert.match(launcher, /String\(resolveFontScale\(settings\)\)/);
  assert.match(launcher, /mediaQuery\.removeEventListener\("change", applyTheme\);\s*clearAppearance\(\);/);
  assert.match(launcher, /removeAttribute\("data-appearance-colors"\)/);
  assert.match(launcher, /removeAttribute\("data-appearance-typography"\)/);
  assert.match(launcher, /removeProperty\("--font-scale"\)/);
  assert.doesNotMatch(launcher, /setWindowBackgroundColor|sendToRenderer/);
});

test("启动器使用八列布局和统一的48px磁贴", () => {
  assert.match(
    styles,
    /\.plugin-launcher-grid \{[\s\S]*grid-template-columns: repeat\(8, minmax\(0, 1fr\)\)/,
  );
  // One shape for every source: no per-kind icon rule and no type badge.
  assert.match(styles, /\.plugin-launcher-icon \{[\s\S]*width: 48px/);
  assert.match(styles, /\.plugin-launcher-icon \{[\s\S]*border-radius: var\(--radius-lg\)/);
  assert.doesNotMatch(styles, /plugin-launcher-icon-(plugin|app)/);
  assert.doesNotMatch(styles, /plugin-launcher-tile-type/);
});

test("the launcher window is resizable and remembers its size", () => {
  assert.match(main, /resizable: true/);
  assert.match(main, /minWidth: PLUGIN_LAUNCHER_MIN_WIDTH/);
  assert.match(main, /resolveLauncherBounds\(/);
  assert.match(main, /writeLauncherWindowState\(dataDir/);
  assert.match(main, /window\.on\("resize", \(\) => schedulePluginLauncherBounds/);
  assert.match(main, /window\.on\("move", \(\) => schedulePluginLauncherBounds/);
});
