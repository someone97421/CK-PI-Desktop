import type { FileHostingHostId, LitterboxExpiration, NormalizedFileHostingSettings } from "./media-input.js";

export const LITTERBOX_EXPIRATIONS = ["1h", "12h", "24h", "72h"] as const;
const ADDED_HOSTS = ["uguume", "qurl"] as const;
export const FILE_HOSTING_HOSTS = ["tflink", "litterbox", "uguu", "tmpfiles", "imgbed", ...ADDED_HOSTS] as const;
export const FILE_HOSTING_NAMES: Record<FileHostingHostId, string> = {
  tflink: "tfLink", litterbox: "Litterbox", uguu: "uguu.se", tmpfiles: "tmpfiles.org", imgbed: "图床小镇",
  uguume: "uguu.me", qurl: "qurl.sh",
};
export const FILE_HOSTING_SECRET_REFS = {
  tflink: "file-hosting:tflink", imgbed: "file-hosting:imgbed",
} as const;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isFileHostingHostId(value: unknown): value is FileHostingHostId {
  return typeof value === "string" && FILE_HOSTING_HOSTS.some(id => id === value);
}

export function upgradeFileHostingHosts(source: Record<string, unknown>): Record<string, unknown> {
  const hosts = source.hosts;
  if (!Array.isArray(hosts) || (hosts.length !== 5 && hosts.length !== 6)) return source;
  const kept = hosts.filter(item => !record(item) || item.id !== "storageto");
  if (kept.length !== 5) return source;
  // 旧列表若没有启用中的站点，升级时不应自行恢复上传。
  const enabled = kept.some(item => record(item) && item.enabled === true);
  return { ...source, hosts: [...kept, ...ADDED_HOSTS.map(id => ({ id, enabled }))] };
}

function validHosts(value: unknown): value is NormalizedFileHostingSettings["hosts"] {
  return Array.isArray(value) && value.length === FILE_HOSTING_HOSTS.length &&
    value.every(item => record(item) && isFileHostingHostId(item.id) && typeof item.enabled === "boolean") &&
    new Set(value.map(item => item.id)).size === FILE_HOSTING_HOSTS.length;
}

export function fileHostingWriteError(value: unknown): string | null {
  if (value === undefined) return null;
  if (!record(value)) return "fileHosting must be an object";
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") return "fileHosting.enabled must be a boolean";
  if (value.hosts !== undefined && !validHosts(value.hosts)) return "fileHosting.hosts must contain each supported host exactly once, with an enabled boolean";
  if (value.cacheHours !== undefined && (typeof value.cacheHours !== "number" || !Number.isSafeInteger(value.cacheHours) || value.cacheHours <= 0)) {
    return "fileHosting.cacheHours must be a positive integer";
  }
  if (value.tflink !== undefined && (!record(value.tflink) || typeof value.tflink.userId !== "string")) return "fileHosting.tflink.userId must be a string";
  if (value.imgbed !== undefined && (!record(value.imgbed) || typeof value.imgbed.dir !== "string" || typeof value.imgbed.randomPath !== "boolean")) {
    return "fileHosting.imgbed must contain dir and randomPath";
  }
  if (value.litterbox !== undefined) {
    if (!record(value.litterbox)) return "fileHosting.litterbox must be an object";
    if (value.litterbox.enabled !== undefined && typeof value.litterbox.enabled !== "boolean") return "fileHosting.litterbox.enabled must be a boolean";
    if (value.litterbox.expiration !== undefined && !LITTERBOX_EXPIRATIONS.includes(value.litterbox.expiration as LitterboxExpiration)) {
      return "fileHosting.litterbox.expiration must be 1h, 12h, 24h or 72h";
    }
  }
  return null;
}

export function normalizeFileHostingSettings(value: unknown): NormalizedFileHostingSettings {
  const source = record(value) ? upgradeFileHostingHosts(value) : {};
  const litterbox = record(source.litterbox) ? source.litterbox : {};
  const enabled = typeof source.enabled === "boolean" ? source.enabled : litterbox.enabled === true;
  const tflink = record(source.tflink) ? source.tflink : {};
  const imgbed = record(source.imgbed) ? source.imgbed : {};
  return {
    enabled,
    hosts: validHosts(source.hosts) ? source.hosts.map(({ id, enabled }) => ({ id, enabled })) : FILE_HOSTING_HOSTS.map(id => ({ id, enabled: true })),
    cacheHours: typeof source.cacheHours === "number" && Number.isSafeInteger(source.cacheHours) && source.cacheHours > 0 ? source.cacheHours : 12,
    tflink: { userId: typeof tflink.userId === "string" ? tflink.userId.trim() : "" },
    imgbed: { dir: typeof imgbed.dir === "string" ? imgbed.dir.trim() : "", randomPath: imgbed.randomPath === true },
    litterbox: {
      enabled,
      expiration: LITTERBOX_EXPIRATIONS.includes(litterbox.expiration as LitterboxExpiration) ? litterbox.expiration as LitterboxExpiration : "24h",
    },
  };
}

export function mergeFileHostingSettings(current: unknown, patch: unknown): NormalizedFileHostingSettings {
  const problem = fileHostingWriteError(patch);
  if (problem) throw new Error(problem);
  const before = normalizeFileHostingSettings(current);
  const source = record(patch) ? patch : {};
  const litterbox = record(source.litterbox) ? source.litterbox : {};
  return normalizeFileHostingSettings({
    ...before, ...source,
    enabled: source.enabled ?? litterbox.enabled ?? before.enabled,
    litterbox: { ...before.litterbox, ...litterbox },
  });
}
