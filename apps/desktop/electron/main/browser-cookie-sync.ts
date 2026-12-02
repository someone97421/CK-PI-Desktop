import type { CookiesSetDetails } from "electron";
import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { bundledBrowseExecutable } from "./bundled-browse.ts";

export type ChromeCookie = {
  name: string;
  value: string;
  domain: string;
  path: string;
  secure: boolean;
  httpOnly: boolean;
  hostOnly?: boolean;
  session?: boolean;
  sameSite?: string;
  expirationDate?: number;
};

export type BrowserCookieSyncResult = {
  ok: boolean;
  scope: "site" | "all";
  synced: number;
  skipped: number;
  total: number;
  cached?: boolean;
  browser?: string;
  hostname?: string;
  error?: string;
};

export type CookieWriter = {
  set: (details: CookiesSetDetails) => Promise<void>;
};

export type BrowseCookieFetchInput = {
  url?: string;
  domain?: string;
  autoStart: boolean;
  timeoutMs: number;
};

export type BrowseCookieFetchOutput = {
  browser?: string;
  name?: string;
  cookies: ChromeCookie[];
};

const AUTO_SYNC_TTL_MS = 5 * 60_000;
const AUTO_SYNC_TIMEOUT_MS = 2_000;
const MANUAL_SITE_TIMEOUT_MS = 12_000;
const MANUAL_ALL_TIMEOUT_MS = 20_000;
const WRITE_CONCURRENCY = 24;
const MAX_CLI_BUFFER_BYTES = 32 * 1024 * 1024;

const MULTI_PART_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "ac.uk",
  "gov.uk",
  "com.cn",
  "net.cn",
  "org.cn",
  "gov.cn",
  "edu.cn",
  "com.hk",
  "com.tw",
  "org.tw",
  "co.jp",
  "ne.jp",
  "or.jp",
  "com.au",
  "net.au",
  "org.au",
  "com.sg",
  "co.kr",
  "com.br",
  "co.in",
  "com.mx",
]);

function isIpAddress(host: string): boolean {
  return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

/** Extract the registrable parent domain so sibling login subdomains come along. */
export function extractCookieDomain(hostname: string): string | null {
  const clean = hostname.trim().toLowerCase().replace(/^\.+|\.+$/g, "");
  if (!clean || clean === "localhost" || isIpAddress(clean)) return null;
  const parts = clean.split(".").filter(Boolean);
  if (parts.length <= 1) return null;
  if (parts.length >= 3) {
    const tailTwo = `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
    if (MULTI_PART_SUFFIXES.has(tailTwo)) {
      return parts.slice(-3).join(".");
    }
  }
  return parts.slice(-2).join(".");
}

function mapSameSite(raw: unknown): CookiesSetDetails["sameSite"] {
  switch (raw) {
    case "no_restriction":
      return "no_restriction";
    case "lax":
      return "lax";
    case "strict":
      return "strict";
    default:
      return "unspecified";
  }
}

export function toElectronCookieDetails(
  cookie: ChromeCookie,
  nowSec = Date.now() / 1000,
): CookiesSetDetails | null {
  if (!cookie || typeof cookie.name !== "string" || !cookie.name) return null;
  if (typeof cookie.domain !== "string" || !cookie.domain.trim()) return null;
  if (typeof cookie.value !== "string") return null;

  const isSession = cookie.session === true;
  if (
    !isSession &&
    typeof cookie.expirationDate === "number" &&
    Number.isFinite(cookie.expirationDate) &&
    cookie.expirationDate <= nowSec
  ) {
    return null;
  }

  const host = cookie.domain.trim().replace(/^\.+/, "");
  if (!host) return null;

  const sameSite = mapSameSite(cookie.sameSite);
  const isHostPrefix = cookie.name.startsWith("__Host-");
  const isSecurePrefix = cookie.name.startsWith("__Secure-");
  const secure = Boolean(
    cookie.secure || isHostPrefix || isSecurePrefix || sameSite === "no_restriction",
  );
  const path = isHostPrefix
    ? "/"
    : typeof cookie.path === "string" && cookie.path.startsWith("/")
      ? cookie.path
      : "/";
  const protocol = secure ? "https:" : "http:";
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  let url: string;
  try {
    url = new URL(`${protocol}//${urlHost}${path}`).toString();
  } catch {
    return null;
  }

  const details: CookiesSetDetails = {
    url,
    name: cookie.name,
    value: cookie.value,
    path,
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite,
  };
  // Omitting `domain` keeps host-only and `__Host-` cookies valid in Chromium.
  if (cookie.hostOnly !== true && !isHostPrefix) {
    details.domain = cookie.domain.trim();
  }
  if (
    !isSession &&
    typeof cookie.expirationDate === "number" &&
    Number.isFinite(cookie.expirationDate)
  ) {
    details.expirationDate = cookie.expirationDate;
  }
  return details;
}

export async function applyChromeCookies(
  cookieStore: CookieWriter,
  cookies: readonly ChromeCookie[],
  nowSec = Date.now() / 1000,
): Promise<{ synced: number; skipped: number; total: number }> {
  const converted: CookiesSetDetails[] = [];
  let skipped = 0;
  for (const cookie of cookies) {
    const details = toElectronCookieDetails(cookie, nowSec);
    if (details) converted.push(details);
    else skipped += 1;
  }
  let synced = 0;
  for (let index = 0; index < converted.length; index += WRITE_CONCURRENCY) {
    const chunk = converted.slice(index, index + WRITE_CONCURRENCY);
    const settled = await Promise.allSettled(chunk.map((item) => cookieStore.set(item)));
    for (const outcome of settled) {
      if (outcome.status === "fulfilled") synced += 1;
      else skipped += 1;
    }
  }
  return { synced, skipped, total: cookies.length };
}

function isRunnableFile(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBrowseExecutable(): string | null {
  const envPath = process.env.THIS_IS_A_AGENT_BROWSE_EXECUTABLE?.trim();
  if (envPath && isAbsolute(envPath) && isRunnableFile(envPath)) return envPath;

  const bundled = bundledBrowseExecutable();
  if (bundled && isRunnableFile(bundled)) return bundled;

  const name = process.platform === "win32" ? "browse.exe" : "browse";
  const dirs = [
    ...(process.env.PATH || "").split(delimiter),
    join(homedir(), ".local", "bin"),
  ];
  for (const dir of dirs) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (isRunnableFile(candidate)) return candidate;
  }
  return null;
}

function parseCookiesPayload(raw: string): BrowseCookieFetchOutput {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const list = Array.isArray(parsed?.cookies) ? parsed.cookies : [];
  const cookies: ChromeCookie[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.name !== "string" ||
      typeof item.value !== "string" ||
      typeof item.domain !== "string"
    ) {
      continue;
    }
    cookies.push({
      name: item.name,
      value: item.value,
      domain: item.domain,
      path: typeof item.path === "string" ? item.path : "/",
      secure: item.secure === true,
      httpOnly: item.httpOnly === true,
      hostOnly: typeof item.hostOnly === "boolean" ? item.hostOnly : undefined,
      session: typeof item.session === "boolean" ? item.session : undefined,
      sameSite: typeof item.sameSite === "string" ? item.sameSite : undefined,
      expirationDate:
        typeof item.expirationDate === "number" && Number.isFinite(item.expirationDate)
          ? item.expirationDate
          : undefined,
    });
  }
  return {
    browser: typeof parsed?.browser === "string" ? parsed.browser : undefined,
    name: typeof parsed?.name === "string" ? parsed.name : undefined,
    cookies,
  };
}

function defaultFetchCookies(input: BrowseCookieFetchInput): Promise<BrowseCookieFetchOutput> {
  const executable = resolveBrowseExecutable();
  if (!executable) {
    return Promise.reject(new Error("未找到内置 browse 工具，请先构建或安装 browse。"));
  }
  const args = ["cookies"];
  if (input.url) args.push("--url", input.url);
  if (input.domain) args.push("--domain", input.domain);
  if (!input.autoStart) args.push("--no-start");

  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        timeout: input.timeoutMs,
        maxBuffer: MAX_CLI_BUFFER_BYTES,
        windowsHide: true,
        env: {
          ...process.env,
          OPENCODE_BROWSER_PORT: process.env.OPENCODE_BROWSER_PORT || "19988",
        },
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = stderr.trim() || error.message;
          reject(new Error(detail));
          return;
        }
        try {
          resolve(parseCookiesPayload(stdout));
        } catch {
          reject(new Error("browse cookies 未返回有效 JSON，请更新内置 browse。"));
        }
      },
    );
  });
}

export type ChromeCookieSyncerDeps = {
  getCookieStore: () => CookieWriter;
  fetchCookies?: (input: BrowseCookieFetchInput) => Promise<BrowseCookieFetchOutput>;
  now?: () => number;
  ttlMs?: number;
};

export function createChromeCookieSyncer(deps: ChromeCookieSyncerDeps) {
  const fetchCookies = deps.fetchCookies ?? defaultFetchCookies;
  const now = deps.now ?? Date.now;
  const ttlMs = deps.ttlMs ?? AUTO_SYNC_TTL_MS;
  const syncedAt = new Map<string, number>();
  const inFlight = new Map<string, Promise<BrowserCookieSyncResult>>();

  async function syncSite(
    rawUrl: string,
    force: boolean,
  ): Promise<BrowserCookieSyncResult> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return { ok: false, scope: "site", synced: 0, skipped: 0, total: 0, error: "INVALID_URL" };
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return { ok: false, scope: "site", synced: 0, skipped: 0, total: 0, error: "UNSUPPORTED_PROTOCOL" };
    }

    const hostname = parsed.hostname.toLowerCase();
    const parentDomain = extractCookieDomain(hostname);
    const cacheKey = parentDomain ?? hostname;

    if (!force) {
      const previous = syncedAt.get(cacheKey);
      if (previous !== undefined && now() - previous < ttlMs) {
        return {
          ok: true,
          scope: "site",
          synced: 0,
          skipped: 0,
          total: 0,
          cached: true,
          hostname,
        };
      }
      const pending = inFlight.get(cacheKey);
      if (pending) return pending;
    }

    const task = (async (): Promise<BrowserCookieSyncResult> => {
      try {
        const fetched = await fetchCookies({
          url: parsed.toString(),
          domain: parentDomain ?? hostname,
          autoStart: force,
          timeoutMs: force ? MANUAL_SITE_TIMEOUT_MS : AUTO_SYNC_TIMEOUT_MS,
        });
        const applied = await applyChromeCookies(deps.getCookieStore(), fetched.cookies, now() / 1000);
        syncedAt.set(cacheKey, now());
        return {
          ok: true,
          scope: "site",
          ...applied,
          browser: fetched.name ?? fetched.browser,
          hostname,
        };
      } catch (error) {
        return {
          ok: false,
          scope: "site",
          synced: 0,
          skipped: 0,
          total: 0,
          hostname,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    })();

    if (!force) {
      inFlight.set(cacheKey, task);
      void task.finally(() => {
        if (inFlight.get(cacheKey) === task) inFlight.delete(cacheKey);
      });
    }
    return task;
  }

  async function syncAll(): Promise<BrowserCookieSyncResult> {
    try {
      const fetched = await fetchCookies({
        autoStart: true,
        timeoutMs: MANUAL_ALL_TIMEOUT_MS,
      });
      const applied = await applyChromeCookies(deps.getCookieStore(), fetched.cookies, now() / 1000);
      const stamp = now();
      for (const cookie of fetched.cookies) {
        const host = cookie.domain.trim().replace(/^\.+/, "").toLowerCase();
        if (!host) continue;
        syncedAt.set(extractCookieDomain(host) ?? host, stamp);
      }
      return {
        ok: true,
        scope: "all",
        ...applied,
        browser: fetched.name ?? fetched.browser,
      };
    } catch (error) {
      return {
        ok: false,
        scope: "all",
        synced: 0,
        skipped: 0,
        total: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  return {
    syncForUrl: (url: string, options?: { force?: boolean }) => syncSite(url, options?.force === true),
    syncAll,
    clearCache: () => syncedAt.clear(),
  };
}
