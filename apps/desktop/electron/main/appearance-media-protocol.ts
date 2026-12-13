import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { nativeImage, net, protocol, type CustomScheme } from "electron";
import { APPEARANCE_MEDIA_SCHEME } from "@pi-desktop/shared";
import { defaultAppIconPath, readAppearanceIconPath, resolveAppearanceMediaProtocolPath } from "./appearance-media";

const MIME_TYPES: Record<string, string> = {
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  mp4: "video/mp4",
  webm: "video/webm",
};

function notFound(): Response {
  return new Response("not found", {
    status: 404,
    headers: { "content-type": "text/plain", "x-content-type-options": "nosniff" },
  });
}

export const APPEARANCE_MEDIA_SCHEME_PRIVILEGES: CustomScheme = {
  scheme: APPEARANCE_MEDIA_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
};

export function installAppearanceMediaProtocol(dataDir: string): void {
  // 外观素材每次替换都会生成新路径，只保留当前图标的派生资源。
  let iconPath: string | undefined;
  let revision = "";
  const icons = new Map<number, Uint8Array<ArrayBuffer>>();
  function appIcon(pathname: string): Response {
    const match = /^\/(32|180|192|512)\.png$/.exec(pathname);
    if (!match && pathname !== "/version") return notFound();
    const path = readAppearanceIconPath(dataDir) ?? defaultAppIconPath();
    if (!path) return notFound();
    if (path !== iconPath) {
      revision = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
      icons.clear();
      iconPath = path;
    }
    const headers = { "cache-control": "no-store" };
    if (!match) return new Response(revision, { headers });
    const size = Number(match[1]);
    let png = icons.get(size);
    if (!png) {
      const image = nativeImage.createFromPath(path);
      if (image.isEmpty()) return notFound();
      png = new Uint8Array(image.resize({ width: size, height: size, quality: "best" }).toPNG());
      icons.set(size, png);
    }
    return new Response(png, { headers: { ...headers, "content-type": "image/png" } });
  }

  protocol.handle(APPEARANCE_MEDIA_SCHEME, async (request) => {
    let fileName: string;
    try {
      const url = new URL(request.url);
      if (url.hostname === "app-icon") return appIcon(url.pathname);
      if (url.hostname !== "local") return notFound();
      fileName = decodeURIComponent(url.pathname.replace(/^\/+/, ""));
    } catch {
      return notFound();
    }
    const path = resolveAppearanceMediaProtocolPath(dataDir, fileName);
    if (!path) return notFound();
    const mimeType = MIME_TYPES[fileName.split(".").pop()?.toLowerCase() ?? ""];
    if (!mimeType) return notFound();
    try {
      // Chromium 的 file loader 提供流式读取及视频 Range/206 支持。
      const response = await net.fetch(pathToFileURL(path).toString(), {
        method: request.method,
        headers: request.headers,
      });
      const headers = new Headers(response.headers);
      headers.set("content-type", mimeType);
      headers.set("cache-control", "no-store");
      headers.set("x-content-type-options", "nosniff");
      headers.set("access-control-allow-origin", "*");
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return notFound();
    }
  });
}
