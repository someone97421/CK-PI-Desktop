import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import test from "node:test";

const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const sharedPackageJson = JSON.parse(
  await readFile(new URL("../../../packages/shared/package.json", import.meta.url), "utf8"),
);
const macOpenFixNote = await readFile(
  new URL("../this-is-a-agent-macOS-opening-help.txt", import.meta.url),
  "utf8",
);
const macOpenScript = await readFile(
  new URL("../this-is-a-agent-macOS-open.command", import.meta.url),
  "utf8",
);
const macOpenScriptStat = await stat(
  new URL("../this-is-a-agent-macOS-open.command", import.meta.url),
);
const dmgBackground = await readFile(
  new URL("../build/dmg-background.png", import.meta.url),
);
const dmgBackgroundRetina = await readFile(
  new URL("../build/dmg-background@2x.png", import.meta.url),
);
const viteConfigSource = await readFile(
  new URL("../electron.vite.config.ts", import.meta.url),
  "utf8",
);
const preloadSource = await readFile(
  new URL("../electron/preload/index.ts", import.meta.url),
  "utf8",
);
const pluginPanelPreloadSource = await readFile(
  new URL("../electron/preload/plugin-panel.ts", import.meta.url),
  "utf8",
);

test("packaging installs only the updater runtime dependency", () => {
  assert.deepEqual(Object.keys(packageJson.dependencies).sort(), [
    "electron-updater",
  ]);

  for (const dependency of [
    "@pi-desktop/agent-runtime",
    "@pi-desktop/i18n",
    "@pi-desktop/plugin-sdk",
    "@pi-desktop/shared",
    "mermaid",
    "pinyin-pro",
    "react",
    "shiki",
  ]) {
    assert.ok(
      packageJson.devDependencies[dependency],
      `${dependency} must be available for bundling without shipping its package tree`,
    );
  }
});

test("renderer output keeps its size controls", async () => {
  // electron-vite's renderer preset hard-defaults minify to false, unlike plain
  // Vite, so leaving it implicit ships unminified chunks.
  assert.match(viteConfigSource, /minify:\s*"esbuild"/);

  // The bundled Chromium supports woff2 universally; woff/truetype src entries
  // would be emitted as assets and never served.
  assert.match(viteConfigSource, /dropLegacyFontFallbacks/);
  assert.match(viteConfigSource, /plugins:\s*\[[^\]]*dropLegacyFontFallbacks\(\)/);

  // build/*.png are electron-builder installer icons (1024px+). The renderer
  // must import the downscaled marks instead.
  const brandLogoSource = await readFile(
    new URL("../src/components/BrandLogo.tsx", import.meta.url),
    "utf8",
  );
  assert.match(brandLogoSource, /"\.\.\/assets\/brand\/logo-light\.png"/);
  assert.match(brandLogoSource, /"\.\.\/assets\/brand\/logo-dark\.png"/);
  assert.doesNotMatch(brandLogoSource, /\.\.\/\.\.\/build\//);
});

test("legacy font fallback stripping only removes redundant fallback sources", () => {
  // Mirror of the pi-drop-legacy-font-fallbacks regex in electron.vite.config.ts.
  const pattern = new RegExp(
    viteConfigSource.match(/code\.replace\(\s*(\/[^\n]+\/g)/)[1].slice(1, -2),
    "g",
  );
  const strip = (css) => css.replace(pattern, "");

  // A KaTeX-shaped face keeps only its woff2 source.
  assert.equal(
    strip('src:url(a.woff2) format("woff2"),url(a.woff) format("woff"),url(a.ttf) format("truetype");'),
    'src:url(a.woff2) format("woff2");',
  );

  // The bundled faces use woff2-variations and must survive untouched.
  const variations = 'src: url("../f.woff2") format("woff2-variations");';
  assert.equal(strip(variations), variations);

  // A face whose only source is a legacy format would otherwise lose every
  // source; the leading comma in the pattern is what protects it.
  for (const soleSource of [
    'src: url(only.woff) format("woff");',
    'src: url(only.ttf) format("truetype");',
  ]) {
    assert.equal(strip(soleSource), soleSource);
  }

  // Stripping must never leave a dangling comma or an empty declaration.
  for (const css of [
    'src:url(a.woff2) format("woff2"),url(a.woff) format("woff");',
    'src:url(a.woff2) format("woff2"),url("data:font/woff;base64,AA)BB") format("woff");',
  ]) {
    const out = strip(css);
    assert.doesNotMatch(out, /,\s*;/);
    assert.doesNotMatch(out, /src:\s*;/);
  }
});

test("main bundles JavaScript dependencies and externalizes only runtime modules", () => {
  assert.doesNotMatch(viteConfigSource, /externalizeDepsPlugin\s*\(/);
  // jiti is listed so the trusted-extension loader's lazy import never
  // enters the main bundle; main itself never loads it (spec 16 §4.2).
  assert.match(viteConfigSource, /external:\s*\["electron-updater", "jiti", "jiti\/static"\]/);
  assert.doesNotMatch(viteConfigSource, /node-pty/);
  assert.doesNotMatch(JSON.stringify(packageJson.dependencies), /node-pty/);
});

test("sandbox preload entries use standalone shared subpath bundles", () => {
  const sharedExports = sharedPackageJson.exports ?? {};

  assert.match(preloadSource, /from "@pi-desktop\/shared\/protocol"/);
  assert.match(pluginPanelPreloadSource, /from "@pi-desktop\/shared\/theme"/);
  assert.ok(sharedExports["./protocol"], "protocol must be available as a shared subpath");
  assert.ok(sharedExports["./theme"], "theme must be available as a shared subpath");
  assert.doesNotMatch(preloadSource, /from "@pi-desktop\/shared"/);
  assert.doesNotMatch(pluginPanelPreloadSource, /from "@pi-desktop\/shared"/);
});

test("packaging keeps only shipped locales and excludes non-runtime artifacts", () => {
  assert.deepEqual(packageJson.build.electronLanguages, [
    "en-US",
    "zh-CN",
    // electron-builder uses underscore locale directories in macOS bundles.
    "zh_CN",
  ]);
  assert.ok(packageJson.build.files.includes("!**/*.map"));
  assert.ok(
    packageJson.build.files.includes(
      "!**/node_modules/*/{test,tests,__tests__,powered-test,example,examples}/**",
    ),
  );
  assert.ok(
    packageJson.build.files.includes(
      "!**/node_modules/**/*.{test,spec}.{js,cjs,mjs}",
    ),
  );
  assert.ok(
    packageJson.build.files.includes(
      "!**/node_modules/node-addon-api/tools/**",
    ),
  );
  assert.ok(
    packageJson.build.files.includes(
      "!**/node_modules/node-addon-api/*.{c,gyp,gypi,h,js,json}",
    ),
  );
  assert.ok(
    packageJson.build.files.includes(
      "!**/node_modules/node-addon-api/README.md",
    ),
  );
  assert.ok(
    !packageJson.build.files.includes("!**/node_modules/node-addon-api/**"),
    "node-addon-api license must not be removed with its build-only files",
  );
  assert.ok(
    packageJson.build.files.every(
      (pattern) => !/LICENSE|NOTICE|\*\.md/.test(pattern),
    ),
    "third-party license and notice files must remain packageable",
  );
  // The agent-runtime dist-bundle mapping must remain a directory copy: the
  // bundle emits dist-bundle/package.json with "type":"module" so the ESM
  // sidecar.js loads in packaged installs (issue #507). Contract tests live
  // in agent-runtime-bundle-package.test.mjs.
  assert.deepEqual(packageJson.build.extraResources, [
    {
      from: "resources/browse",
      to: "browse",
    },
    {
      from: "resources/models.dev",
      to: "models.dev",
    },
    {
      from: "build/tray-icon.png",
      to: "tray-icon.png",
    },
    {
      from: "build/icon.png",
      to: "icon.png",
    },
    {
      from: "../../packages/agent-runtime/dist-bundle",
      to: "agent-runtime",
    },
    // Built-in skills stay outside the asar so they read as plain files.
    {
      from: "resources/skills",
      to: "skills",
    },
    // 配置手册按需复制到会话 scratch，不把正文注入系统提示。
    {
      from: "resources/agent-docs",
      to: "agent-docs",
    },
    // The inline visualization kit (stylesheet, runtime, pinned libraries)
    // is read from disk by the pi-genui: protocol handler.
    {
      from: "resources/gen-ui",
      to: "gen-ui",
    },
    // Bundled first-party plugins, for the same reason: host-core reads their
    // manifests from disk and the views are loaded as file:// pages (ADR 0105).
    {
      from: "resources/plugins",
      to: "plugins",
    },
  ]);
  assert.doesNotMatch(JSON.stringify(packageJson.build), /node-pty/);
});

test("macOS targets follow the native architecture selected by the runner", () => {
  const macTargets = packageJson.build.mac.target;
  assert.deepEqual(
    macTargets.map((entry) => entry.target),
    ["dmg", "zip"],
  );
  assert.ok(
    macTargets.every((entry) => entry.arch === undefined),
    "macOS targets must not pin the package to Apple Silicon",
  );
  assert.doesNotMatch(packageJson.scripts["dist:mac"], /--(?:arm64|x64)/);
});

test("macOS installers expose DMG guidance and retain the ZIP helper", () => {
  assert.deepEqual(packageJson.build.mac.extraDistFiles, [
    "this-is-a-agent-macOS-open.command",
    "this-is-a-agent-macOS-opening-help.txt",
  ]);
  assert.equal(packageJson.build.dmg.background, undefined);
  assert.equal(packageJson.build.dmg.backgroundColor, "#292929");
  assert.deepEqual(packageJson.build.dmg.window, { width: 720, height: 500 });
  assert.equal(packageJson.build.dmg.iconSize, 96);
  assert.equal(packageJson.build.dmg.iconTextSize, 12);
  assert.deepEqual(packageJson.build.dmg.contents, [
    { x: 180, y: 240 },
    { x: 540, y: 240, type: "link", path: "/Applications" },
    {
      x: 470,
      y: 370,
      type: "file",
      name: "If app won't open, read this.txt",
      path: "this-is-a-agent-macOS-opening-help.txt",
    },
  ]);
  assert.doesNotMatch(
    JSON.stringify(packageJson.build.dmg.contents),
    /this-is-a-agent-macOS-open\.command|Open PI-Desktop\.command/,
    "the DMG must not expose the command helper",
  );
  assert.deepEqual([...dmgBackground.subarray(0, 8)], [
    137, 80, 78, 71, 13, 10, 26, 10,
  ]);
  assert.equal(dmgBackground.readUInt32BE(16), 720);
  assert.equal(dmgBackground.readUInt32BE(20), 500);
  assert.deepEqual([...dmgBackgroundRetina.subarray(0, 8)], [
    137, 80, 78, 71, 13, 10, 26, 10,
  ]);
  assert.equal(dmgBackgroundRetina.readUInt32BE(16), 1440);
  assert.equal(dmgBackgroundRetina.readUInt32BE(20), 1000);
  if (process.platform !== "win32") assert.ok(macOpenScriptStat.mode & 0o111, "opening helper must be executable");
  assert.match(
    macOpenFixNote,
    /xattr -r -d com\.apple\.quarantine \/Applications\/this-is-a-agent\.app/,
  );
  assert.match(macOpenFixNote, /trusted this-is-a-agent source/);
  assert.match(macOpenFixNote, /Signed and\s+notarized\s+builds do not need/);
  assert.match(macOpenFixNote, /this-is-a-agent-macOS-open\.command/);
  assert.match(macOpenScript, /\/Applications\/\$\{APP_BUNDLE_NAME\}/);
  assert.match(macOpenScript, /CFBundleIdentifier/);
  assert.match(macOpenScript, /com\.someone97421\.this-is-a-agent/);
  assert.match(macOpenScript, /\/usr\/bin\/xattr -r -d com\.apple\.quarantine/);
  assert.match(macOpenScript, /\/usr\/bin\/open/);
  assert.doesNotMatch(macOpenScript, /\bsudo\s+\//);
  assert.doesNotMatch(macOpenScript, /xattr -cr/);
});

test("packaging does not include removed PTY native payload configuration", () => {
  assert.deepEqual(packageJson.build.asar, { smartUnpack: false });
  assert.deepEqual(packageJson.build.asarUnpack, ["out/renderer/**"]);
  assert.doesNotMatch(JSON.stringify(packageJson.build.files), /node-pty/);
  assert.doesNotMatch(JSON.stringify(packageJson.build.extraResources), /node-pty/);
});

test("main output is minified without renaming and shares one Pi SDK copy", () => {
  const mainConfig = viteConfigSource.slice(
    viteConfigSource.indexOf("  main: {"),
    viteConfigSource.indexOf("  preload: {"),
  );
  assert.match(mainConfig, /minify:\s*"esbuild"/);
  // Packaged builds ship no source maps; identifiers keep stack traces readable.
  assert.match(mainConfig, /minifyIdentifiers:\s*false/);
  assert.match(mainConfig, /plugins:\s*\[dedupeMainPackages\(\)\]/);
  assert.match(
    viteConfigSource,
    /MAIN_SHARED_PACKAGES = \["@earendil-works\/pi-ai", "typebox"\]/,
  );
});
