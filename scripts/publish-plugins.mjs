import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [directory, repo, sourceRepo, sourceCommit] = process.argv.slice(2);
if (!directory || !repo || !sourceRepo || !sourceCommit) {
  throw new Error("用法：node scripts/publish-plugins.mjs <产物目录> <发布仓库> <源码仓库> <源码提交>");
}
if (repo.toLowerCase() === sourceRepo.toLowerCase()) throw new Error("插件必须发布到独立仓库");
const output = resolve(directory);
const tag = "plugins-latest";
const title = "插件下载 · 最新版";
const runGh = (args, options = {}) => execFileSync("gh", args, { encoding: "utf8", ...options });
const releaseArgs = [tag, "--repo", repo];
const packages = JSON.parse(await readFile(join(output, "packages.json"), "utf8"));
const includesMac = packages.some((plugin) => plugin.platform === "mac-universal");
const managed = (name) => name.endsWith(".piplug") && (includesMac || !/-mac-universal-[a-f0-9]{16}\.piplug$/.test(name));
const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR || tmpdir(), "plugin-upload-"));
try {
  const files = new Map();
  const notes = [
    `源码：[${sourceRepo}@${sourceCommit.slice(0, 9)}](https://github.com/${sourceRepo}/commit/${sourceCommit})`,
    "",
    "下载 `.piplug` 后，在桌面应用的「设置 → 插件」中导入。内置插件一般无需手动导入。Computer Use 请按平台选择：Windows x64 选 win-x64，Mac（Apple Silicon / Intel）选 mac-universal；两者均包含离线驱动，使用同一插件 ID，不要交叉导入。",
    "",
    "| 插件 | 版本 | 平台 | 下载 | SHA-256 |",
    "| --- | --- | --- | --- | --- |",
  ];
  for (const { id, version, platform, fileName, sha256 } of packages) {
    const source = join(output, fileName);
    if (createHash("sha256").update(await readFile(source)).digest("hex") !== sha256) {
      throw new Error(`插件包摘要不一致：${fileName}`);
    }
    const asset = `${id}-${version.replaceAll("+", "_")}${platform ? `-${platform}` : ""}-${sha256.slice(0, 16)}.piplug`;
    files.set(asset, sha256);
    await copyFile(source, join(temp, asset));
    notes.push(`| \`${id}\` | \`${version}\` | ${platform ?? "—"} | [下载](https://github.com/${repo}/releases/download/${tag}/${asset}) | \`${sha256}\` |`);
  }
  if (!files.size || files.size !== packages.length) throw new Error("发布清单为空或包含重复包");
  const notesPath = join(temp, "release.md");
  await writeFile(notesPath, notes.join("\n") + "\n");

  const releases = `repos/${repo}/releases`;
  const existing = runGh(["api", "--paginate", `${releases}?per_page=100`, "--jq", `.[] | select(.tag_name == "${tag}") | .id`]).trim();
  if (!existing) {
    runGh(["release", "create", ...releaseArgs, "--draft", "--title", title, "--notes-file", notesPath], { stdio: "inherit" });
  }
  const releaseId = existing || runGh(["release", "view", ...releaseArgs, "--json", "databaseId", "--jq", ".databaseId"]).trim();
  const getAssets = () => new Map(
    JSON.parse(runGh(["api", "--paginate", "--slurp", `${releases}/${releaseId}/assets?per_page=100`])).flat()
      .map((asset) => [asset.name, asset]),
  );
  const before = getAssets();
  for (const [name, sha256] of files) {
    const asset = before.get(name);
    if (asset?.state === "starter") runGh(["api", "--method", "DELETE", `${releases}/assets/${asset.id}`]);
    else if (asset?.digest === `sha256:${sha256}`) continue;
    else if (asset) throw new Error(`远端同名附件的摘要不一致：${name}`);
    runGh(["release", "upload", ...releaseArgs, join(temp, name)], { stdio: "inherit" });
  }
  const after = getAssets();
  for (const [name, sha256] of files) {
    if (after.get(name)?.digest !== `sha256:${sha256}`) throw new Error(`上传后未找到摘要匹配的附件：${name}`);
  }
  if ([...after.keys()].some((name) => name.endsWith(".piplug") && !managed(name))) {
    notes.push("", "本批未更新 macOS 包，仍可在下方附件下载上一份 Mac 版。");
    await writeFile(notesPath, notes.join("\n") + "\n");
  }
  runGh(["release", "edit", ...releaseArgs, "--draft=false", "--latest=true", "--title", title, "--notes-file", notesPath], { stdio: "inherit" });
  for (const [name, asset] of after) {
    if (managed(name) && !files.has(name)) {
      runGh(["api", "--method", "DELETE", `${releases}/assets/${asset.id}`]);
      console.log(`已清理旧包：${name}`);
    }
  }
  const remaining = [...getAssets().keys()].filter(managed);
  if (remaining.length !== files.size || remaining.some((name) => !files.has(name))) throw new Error("发布页的插件列表与打包清单不一致");
  console.log(`已发布 ${files.size} 个插件：https://github.com/${repo}/releases/tag/${tag}`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
