import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { parseSkillFrontmatter } from "@pi-desktop/plugin-sdk";
import { isModeId, MODE_SKILL_ID_RE, MODE_SKILLS_DIR, normalizeMode } from "@pi-desktop/shared";
import type { LoadedSkillDocument } from "../skill-document";
import { legacyPtcResources, type ModeReader } from "./legacy-ptc";
import { readModeBundleFile } from "./mode-bundle-storage";
import type { ModeCatalogService } from "./mode-catalog";

export type ModeSkillCatalog = {
  legacyPtcBundle?: ModeCatalogService["legacyPtcBundle"];
  skillsDirectory: (mode: string) => Promise<string>;
  definition: (mode: string) => Promise<{ bundle?: { disabledSkills: readonly string[] } } | undefined>;
};

const MAX_MODE_SKILL_BYTES = 128 * 1024;
const MAX_MODE_SKILLS = 128;

function skillError(errorCode: string, message: string) {
  return Object.assign(new Error(message), { errorCode });
}

export function modeSkillId(mode: string, localId: string) {
  return `mode:${mode}/${localId}`;
}

export function parseModeSkillId(id: string) {
  const match = /^mode:([^/]+)\/([^/]+)$/.exec(id);
  return match && isModeId(match[1]) && MODE_SKILL_ID_RE.test(match[2])
    ? { mode: match[1], localId: match[2] } : null;
}

// 目录名或文件名决定稳定 ID，文档内的名称只用于显示。
export async function discoverModeSkills(skillsDir: string) {
  if (basename(skillsDir) !== MODE_SKILLS_DIR) throw skillError("MODE_SKILLS_NOT_DIRECTORY", skillsDir);
  const dir = dirname(skillsDir);
  const info = await lstat(skillsDir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info?.isDirectory() || !(await lstat(dir)).isDirectory()) return [];
  const entries = await readdir(skillsDir, { withFileTypes: true });
  const seen = new Set<string>();
  const skills = [];
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0).slice(0, MAX_MODE_SKILLS)) {
    const { name } = entry;
    if (name.startsWith(".") || name.includes("\\")) continue;
    if (!entry.isDirectory() && !(entry.isFile() && /\.md$/i.test(name))) continue;
    const label = entry.isDirectory() ? name : name.slice(0, -3);
    const id = label.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
    if (!MODE_SKILL_ID_RE.test(id) || seen.has(id)) continue;
    const reference = `${MODE_SKILLS_DIR}/${name}${entry.isDirectory() ? "/SKILL.md" : ""}`;
    const { text } = await readModeBundleFile(dir, reference, MAX_MODE_SKILL_BYTES);
    if (!text) continue;
    const parsed = parseSkillFrontmatter(text);
    if (!parsed.body.trim()) continue;
    seen.add(id);
    skills.push({ id, name: parsed.name?.trim() || label, path: join(dir, reference), reference,
      ...(parsed.description?.trim() ? { description: parsed.description.trim() } : {}) });
  }
  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

async function policy(catalog: ModeSkillCatalog, mode: string) {
  const directory = await catalog.skillsDirectory(mode);
  const definition = await catalog.definition(mode);
  if (!definition?.bundle) return undefined;
  return { directory, disabled: new Set(definition.bundle.disabledSkills) };
}

export async function enabledModeSkills(catalog: ModeSkillCatalog, mode: string) {
  const current = await policy(catalog, mode);
  if (!current) return [];
  return (await discoverModeSkills(current.directory))
    .filter(skill => !current.disabled.has(skill.id))
    .map(({ id, name, description }) => ({ id: modeSkillId(mode, id), name, ...(description ? { description } : {}) }));
}

export async function enabledModeSkillsOrNone(catalog: ModeSkillCatalog | undefined, mode: string) {
  return catalog ? enabledModeSkills(catalog, mode).catch(() => []) : [];
}

export async function loadModeSkillDocument(catalog: ModeSkillCatalog, mode: string, id: string): Promise<LoadedSkillDocument | null> {
  const scoped = parseModeSkillId(id);
  if (!scoped) return null;
  if (scoped.mode !== mode) throw skillError("MODE_SKILL_MODE_MISMATCH", `技能 ${id} 不属于当前模式 ${mode}`);
  const current = await policy(catalog, mode);
  if (current?.disabled.has(scoped.localId)) throw skillError("MODE_SKILL_DISABLED", `技能 ${id} 已停用`);
  if (current) {
    const skill = (await discoverModeSkills(current.directory)).find(item => item.id === scoped.localId);
    if (skill) {
      const { text } = await readModeBundleFile(dirname(current.directory), skill.reference, MAX_MODE_SKILL_BYTES);
      const parsed = text && parseSkillFrontmatter(text);
      if (parsed && parsed.body.trim()) return { id, name: parsed.name?.trim() || skill.name, body: parsed.body, location: skill.path };
    }
  }
  throw skillError("MODE_SKILL_NOT_FOUND", `技能 ${id} 已不可用`);
}

export function createModeSkillRuntime({ catalog, getHost }: { catalog: ModeSkillCatalog; getHost: () => ModeReader | null }) {
  return {
    async catalog(mode: string, sessionId?: string) {
      const legacy = await legacyPtcResources(getHost(), catalog, mode, sessionId);
      return enabledModeSkillsOrNone(legacy ? legacy.skills : catalog, mode);
    },
    async loadForSession(id: string, sessionId: string) {
      if (!parseModeSkillId(id)) return null;
      const host = getHost();
      if (!host) throw skillError("HOST_UNAVAILABLE", "无法读取会话模式");
      const detail = await host.call<{ session?: { mode?: string } }>("session.get", { id: sessionId, messageLimit: 1 });
      if (!detail.session) throw skillError("MODE_NOT_FOUND", "找不到会话模式");
      const mode = normalizeMode(detail.session.mode ?? (await host.call<{ defaultMode?: string }>("settings.get")).defaultMode);
      const legacy = await legacyPtcResources(host, catalog, mode, sessionId);
      if (legacy && !legacy.skills) throw skillError("MODE_SKILL_NOT_FOUND", "旧模式技能不可用");
      return loadModeSkillDocument(legacy?.skills ?? catalog, mode, id);
    },
  };
}
