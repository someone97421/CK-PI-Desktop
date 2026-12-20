import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join } from "node:path";
import { readModeBundleReferences, type UserModeBundle, type UserModeBundleFile } from "@pi-desktop/agent-runtime";
import { MODE_BUNDLE_FILE, MODE_DOCUMENT_FILE, MODE_LIMITS, MODE_SKILLS_DIR, normalizeModeBundlePath } from "@pi-desktop/shared";

// 清单引用由运行库解析；磁盘层不跟随链接，缺失的清单与损坏的清单必须区分。
export async function readModeBundleFile(dir: string, path: string, limit: number): Promise<UserModeBundleFile> {
  const filePath = join(dir, path);
  const file: UserModeBundleFile = { path, filePath, text: null };
  try {
    if (!(await lstat(dir)).isDirectory()) return { ...file, problem: "模式目录无效" };
    let current = dir;
    for (const part of path.split("/")) {
      if (!part || part === "." || part === ".." || part.includes("\\")) return { ...file, problem: "模式路径无效" };
      current = join(current, part);
      const info = await lstat(current);
      if (current === filePath ? !info.isFile() : !info.isDirectory()) return { ...file, problem: "模式文件或目录无效" };
    }
    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.nlink > 1 || info.size > limit) return { ...file, problem: "文件不是独立普通文件或超过大小限制" };
      file.text = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") file.problem = String(error);
  }
  return file;
}

export async function readUserModeBundle(dir: string, source?: string): Promise<{ bundle: UserModeBundle; templates: Record<string, string> } | undefined> {
  const manifest = source === undefined
    ? await readModeBundleFile(dir, MODE_BUNDLE_FILE, MODE_LIMITS.fileBytes)
    : { text: source, problem: undefined };
  if (manifest.text === null && !manifest.problem) return undefined;
  const bundle: UserModeBundle = {
    filePath: join(dir, MODE_BUNDLE_FILE), source: manifest.text, problem: manifest.problem, subagents: [],
  };
  const templates: Record<string, string> = {};
  const result = { bundle, templates };
  if (!manifest.text) return result;
  const parsed = readModeBundleReferences(manifest.text);
  if (!parsed.ok) return result;
  const { promptFile, subagents } = parsed.references;
  const templatePaths = new Set<string>();
  const artifacts = parsed.frontmatter.artifacts;
  if (artifacts && typeof artifacts === "object") {
    for (const value of Object.values(artifacts)) {
      if (!value || typeof value !== "object" || !("template" in value) || typeof value.template !== "string") continue;
      const ref = value.template.trim();
      if (ref.startsWith("templates/") && ref.endsWith(".md") && normalizeModeBundlePath(ref).ok) templatePaths.add(ref);
    }
  }
  const claimed = [MODE_BUNDLE_FILE, MODE_DOCUMENT_FILE, MODE_SKILLS_DIR];
  for (const reference of [promptFile, ...subagents, ...templatePaths]) {
    const key = reference.toLowerCase();
    if (key === "templates" || claimed.some(other => key === other || key.startsWith(`${other}/`) || other.startsWith(`${key}/`))) {
      bundle.source = null;
      bundle.problem = `模式包文件路径冲突：${reference}`;
      return result;
    }
    claimed.push(key);
  }
  bundle.prompt = await readModeBundleFile(dir, promptFile, MODE_LIMITS.promptBytes * 2);
  for (const ref of subagents) bundle.subagents.push(await readModeBundleFile(dir, ref, MODE_LIMITS.fileBytes));
  for (const ref of templatePaths) {
    const file = await readModeBundleFile(dir, ref, MODE_LIMITS.fileBytes);
    if (file.text !== null) templates[ref] = file.text;
  }
  return result;
}
