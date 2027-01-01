import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const windows = process.platform === "win32";

export const BUILTIN_PLUGIN_SOURCES = [
  {
    id: "net.aiuo.session-title", directory: "session-title",
    enabledByDefault: false,
    assets: ["panel", "package.json", "LICENSE", "UPSTREAM.md"], browserEntries: [],
  },
  {
    id: "local.lan-remote-control", directory: "lan-remote-control",
    enabledByDefault: true,
    assets: ["settings", "adapter", "README.md", "MCP-CONNECTOR.md", "MCP-VERIFICATION.md"], browserEntries: ["settings/access.js", "adapter/projection.js", "adapter/canvas-capture.js"],
  },
  {
    id: "local.codex-pet", directory: "codex-pet",
    enabledByDefault: false,
    assets: ["ui", "shared", "pets", "README.md"], browserEntries: [], rendererEntry: "renderer/index.js",
  },
  {
    id: "ck.follow-up", directory: "next-reply", enabledByDefault: false,
    assets: ["panel"], browserEntries: [], rendererEntry: "renderer/index.js",
  },
  {
    id: "local.antigravity-cli-subagent", directory: "antigravity-cli-subagent", enabledByDefault: false,
    assets: ["agy.js", "mcp-server.js", "report-settings.js", "renderer/index.html", "renderer/panel.css", "renderer/panel.js"], browserEntries: [],
  },
  {
    id: "local.canvas-bridge", directory: "canvas-bridge", enabledByDefault: false,
    assets: ["panel", "README.md"], browserEntries: [],
  },
  {
    id: "local.blender-bridge", directory: "blender-bridge", enabledByDefault: false,
    supported: windows || (process.platform === "darwin" && process.arch === "arm64"),
    assets: ["bridge.py", "renderer/index.html", "renderer/panel.js", "mcp/server.py", "mcp/blender_bridge.py",
      ...(windows ? ["dock_win.py", "mcp/launch.ps1", "mcp/win_pipe.py"] : ["mcp/launch.sh"])], browserEntries: [],
    prepareNative(source, destination, manifest) {
      if (windows) {
        const server = manifest.contributes.mcpServers[0];
        server.command = "powershell.exe";
        server.args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", "mcp/launch.ps1"];
        return manifest;
      }
      execFileSync("/usr/bin/xcrun", ["clang", "-arch", "arm64", "-mmacosx-version-min=12.0",
        "-dynamiclib", "-fobjc-arc", "-O2", "-framework", "Cocoa", "-framework", "CoreGraphics",
        "-install_name", "@rpath/dock.dylib", join(source, "dock.m"), "-o", join(destination, "dock.dylib")],
      { stdio: "inherit" });
    },
  },
];

export async function prepareBuiltinPlugins(root, resources = join(root, "apps/desktop/resources/plugins"), sources = BUILTIN_PLUGIN_SOURCES) {
  const require = createRequire(join(root, "plugins/lan-remote-control/package.json"));
  const { build } = require("esbuild");
  const scratch = process.env.PI_SCRATCH_DIR || tmpdir();
  await mkdir(scratch, { recursive: true });
  const staging = await mkdtemp(join(scratch, "builtin-plugins-"));
  const supported = sources.filter((plugin) => plugin.supported !== false);
  try {
    for (const plugin of supported) {
      const source = join(root, "plugins", plugin.directory);
      const destination = join(staging, plugin.id);
      const manifest = JSON.parse(await readFile(join(source, "manifest.json"), "utf8"));
      if (manifest.id !== plugin.id || manifest.enabledByDefault !== plugin.enabledByDefault) {
        throw new Error(`内置插件 ID 或默认启用状态不匹配：${plugin.directory}`);
      }
      await mkdir(destination, { recursive: true });
      for (const asset of plugin.assets) {
        await cp(join(source, asset), join(destination, asset), { recursive: true });
      }
      const platformManifest = plugin.prepareNative?.(source, destination, manifest);
      if (platformManifest) await writeFile(join(destination, "manifest.json"), JSON.stringify(platformManifest, null, 2) + "\n");
      else await cp(join(source, "manifest.json"), join(destination, "manifest.json"));
      await build({
        entryPoints: [join(source, manifest.main)],
        outfile: join(destination, manifest.main),
        bundle: true, platform: "node", target: "node22", format: "cjs",
        external: ["bufferutil", "utf-8-validate"],
        sourcemap: false, legalComments: "eof",
      });
      if (manifest.renderer) {
        await build({
          entryPoints: [join(source, plugin.rendererEntry || manifest.renderer)],
          outfile: join(destination, manifest.renderer),
          bundle: true, platform: "browser", target: "es2022", format: "esm",
          external: ["react", "react-dom", "react/jsx-runtime"],
          sourcemap: false, legalComments: "eof",
        });
      }
      for (const entry of plugin.browserEntries) {
        await build({
          entryPoints: [join(source, entry)], outfile: join(destination, entry),
          bundle: true, platform: "browser", target: ["chrome110", "safari16"], format: "esm",
          sourcemap: false, legalComments: "eof",
        });
      }
    }
    await mkdir(resources, { recursive: true });
    for (const plugin of sources) {
      const destination = join(resources, plugin.id);
      await rm(destination, { recursive: true, force: true });
      if (plugin.supported === false) continue;
      await cp(join(staging, plugin.id), destination, { recursive: true });
    }
    console.log(`已准备 ${supported.length} 个内置插件`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
