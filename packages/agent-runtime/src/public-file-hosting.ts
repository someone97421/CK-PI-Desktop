import { Blob } from "node:buffer";
import { createHash } from "node:crypto";
import { fetch, FormData } from "undici";
import {
  FILE_HOSTING_NAMES, FILE_HOSTING_SECRET_REFS, normalizeFileHostingSettings,
  type ExternalMediaReference, type FileHostingHostId, type FileHostingSettings,
  type FileHostingTestInput, type FileHostingTestResult, type NormalizedFileHostingSettings,
} from "@pi-desktop/shared";

const HOUR = 3_600_000;
const TIMEOUT = 120_000;
const ENDPOINTS: Record<FileHostingHostId, string> = {
  tflink: "https://tmpfile.link/api/upload",
  litterbox: "https://litterbox.catbox.moe/resources/internals/api.php",
  uguu: "https://uguu.se/upload",
  tmpfiles: "https://tmpfiles.org/api/v1/upload",
  imgbed: "https://vip2.imgbed.cn/img/api/upload",
  uguume: "https://uguu.me/upload",
  qurl: "https://qurl.sh",
};

type UploadResult = { url: string; expiresAt?: number; cleanup?: () => Promise<void>; credentialFingerprint?: string };
type ReadSecret = (secretRef: string) => Promise<string | null>;
let readSecret: ReadSecret = async () => null;
const links = new Map<string, { reference: ExternalMediaReference; host: FileHostingHostId; credentialFingerprint?: string }>();
let cacheGeneration = 0;

export function configureFileHostingSecrets(reader: ReadSecret): void {
  readSecret = reader;
  clearFileHostingCache();
}

export function clearFileHostingCache(): void {
  cacheGeneration++;
  links.clear();
}

function credentialFingerprint(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function publicUrl(value: unknown): string {
  if (typeof value !== "string") throw new Error("未返回有效公网链接");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("未返回有效公网链接"); }
  const host = url.hostname.toLowerCase();
  const parts = host.split(".").map(Number);
  const privateV4 = parts.length === 4 && parts.every(Number.isInteger) && (
    [0, 10, 127].includes(parts[0]) || (parts[0] === 192 && parts[1] === 168) ||
    (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) || (parts[0] === 169 && parts[1] === 254)
  );
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || privateV4 ||
      host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host === "[::1]" || host === "[::]" || /^\[(?:f[cd]|fe[89ab]|::ffff:)/i.test(host)) {
    throw new Error("返回的链接不是公网 HTTP(S) 地址");
  }
  return url.href;
}

function errorMessage(error: unknown, secrets: string[] = []): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) if (secret) message = message.replaceAll(secret, "[REDACTED]");
  return message;
}

function tmpfilesUrl(value: unknown): URL {
  if (typeof value !== "string") throw new Error("tmpfiles.org 未返回下载链接");
  const url = new URL(value, "https://tmpfiles.org");
  if (url.origin !== "https://tmpfiles.org" || url.username || url.password || url.hash) throw new Error("tmpfiles.org 返回非预期链接");
  return url;
}

const SIGNED_PATH = /^\/dl\/\d+\.[\w-]+(\/[A-Za-z0-9_-]+\/[^/]+)$/;
async function tmpfilesDirectUrl(value: unknown, signal: AbortSignal): Promise<string> {
  const page = tmpfilesUrl(value);
  if (SIGNED_PATH.test(page.pathname)) return page.href;
  if (!/^\/[A-Za-z0-9_-]+\/[^/]+$/.test(page.pathname)) throw new Error("tmpfiles.org 返回非预期下载页");
  const response = await fetch(page.href, { signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`读取下载页失败（HTTP ${response.status}）`);
  }
  const html = await response.text();
  for (const [tag] of html.matchAll(/<a\s[^>]*>/gi)) {
    const attr = (name: string) => {
      const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
      return match?.[1] ?? match?.[2] ?? match?.[3];
    };
    if (!attr("class")?.split(/\s+/).includes("download")) continue;
    const href = attr("href");
    if (!href) continue;
    const url = tmpfilesUrl(href.replace(/&amp;/g, "&"));
    if (SIGNED_PATH.exec(url.pathname)?.[1] === page.pathname) return url.href;
  }
  throw new Error("tmpfiles.org 下载页未返回有效签名直链");
}

async function deleteTestFile(url: string): Promise<void> {
  const response = await fetch(url, { method: "DELETE", signal: AbortSignal.timeout(15_000), redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`删除测试文件失败（HTTP ${response.status}）`);
  }
  const text = await response.text();
  if (/(?:^|[,{])\s*"success"\s*:\s*false\b/i.test(text)) throw new Error("平台返回删除失败");
}

async function uploadToHost(
  host: FileHostingHostId, blob: Blob, filename: string, settings: NormalizedFileHostingSettings,
  parentSignal?: AbortSignal, test = false,
): Promise<UploadResult> {
  parentSignal?.throwIfAborted();
  if (host === "tmpfiles" && blob.size > 100_000_000) throw new Error("文件超过 tmpfiles.org 的 100MB 上限");
  if (host === "litterbox" && blob.size > 1_000_000_000) throw new Error("文件超过 Litterbox 的 1GB 上限");
  if (host === "uguume" && blob.size > 128 * 1024 * 1024) throw new Error("文件超过 uguu.me 的 128 MiB 上限");
  if (host === "qurl" && blob.size > 500_000_000) throw new Error("文件超过 qurl.sh 的 500 MB 上限");
  const timeout = AbortSignal.timeout(TIMEOUT);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
  let token = "";
  try {
    const body = new FormData();
    const headers: Record<string, string> = {};
    if (host !== "qurl") {
      const field = host === "uguu" || host === "uguume" ? "files[]" : host === "litterbox" ? "fileToUpload" : "file";
      body.set(field, blob, filename);
    }
    if (host === "tflink") {
      token = await readSecret(FILE_HOSTING_SECRET_REFS.tflink) ?? "";
      if (Boolean(settings.tflink.userId) !== Boolean(token)) throw new Error("tfLink 用户 ID 与 Token 需同时配置，或同时清空以匿名上传");
      if (token) {
        headers["X-User-Id"] = settings.tflink.userId;
        headers["X-Auth-Token"] = token;
      }
    } else if (host === "litterbox") {
      body.set("reqtype", "fileupload");
      body.set("time", settings.litterbox.expiration);
    } else if (host === "imgbed") {
      token = await readSecret(FILE_HOSTING_SECRET_REFS.imgbed) ?? "";
      if (!token) throw new Error("未配置图床小镇 API Token");
      body.set("uid", token);
      body.set("fileName", filename);
      if (settings.imgbed.dir) body.set("dir", settings.imgbed.dir);
      body.set("randomPath", String(settings.imgbed.randomPath));
    }
    signal.throwIfAborted();
    const startedAt = Date.now();
    // 公网请求只携带本站凭据，不能继承模型的认证 headers 或 fetch 包装器。
    // qurl 的二进制文件默认只能读取一次，模型预取和后续回放需要可复用的直链。
    const response = host === "qurl"
      ? await fetch(`${ENDPOINTS.qurl}/${encodeURIComponent(filename)}`, {
        method: "PUT", body: blob, signal, redirect: "error",
        headers: { "Content-Type": "application/octet-stream", "X-Format": "json", "X-Downloads": "100" },
      })
      : await fetch(ENDPOINTS[host], { method: "POST", body, headers, signal, redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`上传失败（HTTP ${response.status}）`);
    }
    const text = await response.text();
    signal.throwIfAborted();
    if (host === "litterbox") {
      const url = publicUrl(text.trim());
      if (new URL(url).origin !== "https://litter.catbox.moe") throw new Error("Litterbox 返回非预期链接");
      return { url, expiresAt: startedAt + Number.parseInt(settings.litterbox.expiration, 10) * HOUR };
    }
    let result: Record<string, unknown>;
    try { result = object(JSON.parse(text)); } catch { throw new Error("平台返回非 JSON 响应"); }
    if (result.success === false) throw new Error("平台返回上传失败");
    let value: unknown;
    let expiresAt: number | undefined;
    let cleanup: UploadResult["cleanup"];
    switch (host) {
      case "tflink": value = result.downloadLinkEncoded || result.downloadLink; break;
      case "uguu":
      case "uguume":
        value = (Array.isArray(result.files) ? object(result.files[0]).url : undefined) || result.url;
        expiresAt = startedAt + 3 * HOUR;
        break;
      case "qurl": {
        const direct = new URL(publicUrl(result.url));
        if (direct.origin !== ENDPOINTS.qurl) throw new Error("qurl.sh 返回非预期链接");
        direct.searchParams.set("raw", "true");
        if (typeof result.expires_at !== "number" || !Number.isFinite(result.expires_at)) throw new Error("qurl.sh 未返回有效过期时间");
        return { url: direct.href, expiresAt: result.expires_at * 1000 };
      }
      case "tmpfiles":
        if (result.status !== "success") throw new Error("tmpfiles.org 返回上传失败");
        value = await tmpfilesDirectUrl(object(result.data).url, signal);
        expiresAt = startedAt + HOUR;
        break;
      case "imgbed":
        value = result.url;
        if (test) cleanup = async () => {
          const id = result.id;
          if (!((typeof id === "string" && id.trim()) || (typeof id === "number" && Number.isFinite(id)))) throw new Error("图床小镇未返回可删除的文件 ID");
          const url = new URL("https://vip2.imgbed.cn/img/delete");
          url.search = new URLSearchParams({ id: String(id), uid: token }).toString();
          try { await deleteTestFile(url.href); } catch { throw new Error("图床小镇测试文件删除失败或超时"); }
        };
        break;
    }
    const url = publicUrl(value);
    if (token && url.includes(token)) throw new Error("平台返回的链接包含认证凭据");
    signal.throwIfAborted();
    return { url, expiresAt, cleanup, ...((host === "tflink" || host === "imgbed") ? { credentialFingerprint: credentialFingerprint(token) } : {}) };
  } catch (error) {
    parentSignal?.throwIfAborted();
    if (timeout.aborted) throw new Error("上传超时（120 秒）");
    throw new Error(errorMessage(error, [token]));
  }
}

export async function uploadToPublicFileHosting(
  contentKey: string, loadBlob: () => Promise<Blob>, filename: string, mimeType: string, size: number,
  config: FileHostingSettings | undefined, signal?: AbortSignal,
): Promise<ExternalMediaReference> {
  signal?.throwIfAborted();
  const settings = normalizeFileHostingSettings(config);
  if (!settings.enabled) throw new Error("公网文件托管尚未开启。请在设置 → 模型和服务 → 文件托管中开启，或改用 Base64。");
  const hosts = settings.hosts.filter(host => host.enabled);
  if (!hosts.length) throw new Error("没有启用任何公网文件托管平台");
  const generation = cacheGeneration;
  const key = createHash("sha256").update(JSON.stringify([contentKey, mimeType, size, settings])).digest("hex");
  const now = Date.now();
  for (const [id, item] of links) if ((item.reference.expiresAt ?? 0) <= now + 60_000) links.delete(id);
  const cached = links.get(key);
  if (cached) {
    if (cached.host !== "tflink" && cached.host !== "imgbed") return cached.reference;
    try {
      const token = await readSecret(FILE_HOSTING_SECRET_REFS[cached.host]) ?? "";
      signal?.throwIfAborted();
      if (generation === cacheGeneration && credentialFingerprint(token) === cached.credentialFingerprint) return cached.reference;
    } catch {
      signal?.throwIfAborted();
    }
    if (links.get(key) === cached) links.delete(key);
  }
  const blob = await loadBlob();
  const errors: string[] = [];
  for (const { id } of hosts) {
    signal?.throwIfAborted();
    try {
      const startedAt = Date.now();
      const result = await uploadToHost(id, blob, filename, settings, signal);
      signal?.throwIfAborted();
      const expiresAt = Math.min(startedAt + settings.cacheHours * HOUR, result.expiresAt ?? Infinity);
      if (expiresAt <= Date.now() + 60_000) throw new Error("返回的链接已经过期或即将过期");
      const reference = { url: result.url, mimeType, size, expiresAt };
      if (generation === cacheGeneration) links.set(key, { reference, host: id, credentialFingerprint: result.credentialFingerprint });
      return reference;
    } catch (error) {
      signal?.throwIfAborted();
      errors.push(`${FILE_HOSTING_NAMES[id]}：${errorMessage(error)}`);
    }
  }
  throw new Error(`公网托管链均失败：${errors.join("；")}`);
}

export async function testFileHosting(input: FileHostingTestInput): Promise<FileHostingTestResult> {
  const startedAt = Date.now();
  const sample = new Blob([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJklEQVR4nO3NMQ0AAAwDoEqv9KrYsQQMkB6LQCAQCAQCgUAg+BIMLd4AW+JNPdoAAAAASUVORK5CYII=", "base64")], { type: "image/png" });
  try {
    const result = await uploadToHost(input.hostId, sample, "hosting-test.png", normalizeFileHostingSettings(input.settings), undefined, true);
    const elapsedMs = Date.now() - startedAt;
    if (!result.cleanup) return { ok: true, elapsedMs, cleanup: "expires" };
    try {
      await result.cleanup();
      return { ok: true, elapsedMs, cleanup: "deleted" };
    } catch (error) {
      return { ok: true, elapsedMs, cleanup: "failed", cleanupError: errorMessage(error) };
    }
  } catch (error) {
    return { ok: false, elapsedMs: Date.now() - startedAt, error: errorMessage(error) };
  }
}
