import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { prepareBuiltinPlugins } from "./prepare-builtin-plugins.mjs";

const root = resolve(import.meta.dirname, "..");
const [out] = process.argv.slice(2);
if (!out) throw new Error("用法：node scripts/pack-plugins.mjs <新建的输出目录>");
const output = resolve(out);
const scratch = process.env.PI_SCRATCH_DIR || tmpdir();
await mkdir(scratch, { recursive: true });
const temp = await mkdtemp(join(scratch, "plugin-release-"));
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));

try {
  const builtin = join(temp, "builtin");
  const devkit = join(temp, "devkit.mjs");
  await prepareBuiltinPlugins(root, builtin);
  await build({
    entryPoints: [join(root, "packages/plugin-devkit/src/pack.ts")],
    outfile: devkit,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    alias: { "@pi-desktop/plugin-sdk": join(root, "packages/plugin-sdk/src/index.ts") },
  });
  const { pack } = await import(pathToFileURL(devkit).href);
  const sources = [
    ...["pi.browser", "pi.file-manager", "pi.terminal", "local.subagent-observer"].map((id) =>
      [join(root, "apps/desktop/resources/plugins", id)]),
    ...["net.aiuo.session-title", "ck.follow-up"].map((id) => [join(builtin, id)]),
    ...["canvas-bridge", "zcode-pool"].map((dir) => [join(root, "plugins", dir)]),
    ...["lan-remote-control", "codex-pet", "file-review", "computer-use-win"].map((dir) =>
      [join(root, "plugins", dir), true]),
  ];
  const packages = [];
  for (const [source, custom] of sources) {
    const { id, version } = await readJson(join(source, "manifest.json"));
    const outDir = join(temp, "packages", id);
    let fileName;
    if (custom) {
      execFileSync(process.execPath, [join(source, "scripts/build.mjs"), "--pack"], {
        cwd: source,
        stdio: "inherit",
        env: { ...process.env, PI_SCRATCH_DIR: temp, PI_PLUGIN_PACK_DIR: outDir, PI_PLUGIN_DEVKIT: devkit },
      });
      const files = (await readdir(outDir)).filter((name) => name.endsWith(".piplug"));
      if (files.length !== 1) throw new Error(`${id} 应生成且只生成一个安装包`);
      [fileName] = files;
    } else {
      const result = await pack(source, { outDir });
      for (const warning of result.check.warnings) console.warn(`${id}: ${warning.message}`);
      fileName = result.fileName;
    }
    const sha256 = createHash("sha256").update(await readFile(join(outDir, fileName))).digest("hex");
    const platform = fileName.endsWith("-win-x64.piplug") ? "win-x64" : undefined;
    packages.push({ id, version, platform, fileName, sha256 });
    console.log(`${fileName}  ${sha256}`);
  }

  const mac = join(root, "plugins/computer-use-mac");
  const { version: macVersion } = await readJson(join(mac, "package.json"));
  const macId = "cn.star.computer-use";
  const macFile = `${macId}-${macVersion}.piplug`;
  const macPackage = await readFile(join(mac, "dist", macFile)).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (macPackage) {
    const { shasum } = await readJson(join(mac, "dist/build-info.json"));
    const sha256 = createHash("sha256").update(macPackage).digest("hex");
    if (sha256 !== shasum) throw new Error("Mac 安装包与 build-info.json 的摘要不一致");
    await writeFile(join(temp, "packages", macId, macFile), macPackage);
    packages.push({ id: macId, version: macVersion, platform: "mac-universal", fileName: macFile, sha256 });
    console.log(`采用已构建的 Mac 安装包：${macFile}  ${sha256}`);
  }
  await mkdir(output);
  for (const { id, fileName } of packages) {
    await copyFile(join(temp, "packages", id, fileName), join(output, fileName));
  }
  await writeFile(join(output, "packages.json"), `${JSON.stringify(packages, null, 2)}\n`);
  console.log(`已打包 ${packages.length} 个插件：${output}`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
