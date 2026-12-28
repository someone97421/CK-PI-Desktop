"use strict";

const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { pipeline } = require("node:stream");
const { createBrotliDecompress, createUnzip } = require("node:zlib");
const { injectCanvas } = require("./canvas-page.cjs");

const secret = () => randomBytes(32).toString("base64url");
const prefix = "/__pi_canvas/";
const ticketName = "__piCanvasTicket";

// 入口保留画布自己的路由。资源用独立的随机路径，不向不透明源交出插件调用权或设备凭据。
function isCanvasRequest(url) {
  return url.pathname.startsWith(prefix) || url.searchParams.has(ticketName);
}

function failPage(res, status, stage) {
  res.writeHead(status, { "Content-Type": "text/html; charset=utf-8" }).end(
    `<script>parent.postMessage({type:'pi-canvas:load',channel:new URLSearchParams(location.search).get('embedChannel'),stage:'${stage}'},'*')</script>`);
}

function serveCanvas(views, req, res, url) {
  // 即使直接打开资源也不能获得远控页的同源权限。
  res.setHeader("Content-Security-Policy", "sandbox allow-scripts allow-forms allow-downloads; frame-ancestors 'self' chrome-extension:");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  if (req.headers.origin && req.headers.origin !== "null") return res.writeHead(403).end();
  const ticket = url.searchParams.get(ticketName);
  const entry = ticket !== null && !url.pathname.startsWith(prefix);
  for (const { proxy } of views) {
    if (!proxy || !proxy.active()) continue;
    if (entry ? !proxy.consume(ticket, url, req.method) : !url.pathname.startsWith(proxy.base + "/")) continue;
    if (req.headers.origin === "null") {
      res.setHeader("Access-Control-Allow-Origin", "null");
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Disposition, X-Nas-Login-Required, ETag, Retry-After");
      if (req.method === "OPTIONS" && req.headers["access-control-request-method"]) {
        return res.writeHead(204, {
          "Access-Control-Allow-Methods": req.headers["access-control-request-method"],
          "Access-Control-Allow-Headers": req.headers["access-control-request-headers"] || "*",
          "Access-Control-Max-Age": "600",
        }).end();
      }
    }
    if (entry) url.searchParams.delete(ticketName);
    proxy.handle(req, res, url, entry).catch(() => {
      if (res.headersSent) res.destroy();
      else if (entry) failPage(res, 502, "proxy");
      else res.writeHead(502).end();
    });
    return;
  }
  if (ticket !== null) return failPage(res, 403, "expired");
  res.writeHead(403).end();
}

function upgradeCanvas(views, req, socket, head, url) {
  if (req.headers.origin === "null") {
    for (const { proxy } of views) {
      if (proxy?.active() && url.pathname.startsWith(proxy.base + "/")) return proxy.upgrade(req, socket, head, url);
    }
  }
  socket.destroy();
}

// 目标只来自宿主已登录的回环连接，外部的 Host、协议和端口不参与寻址。
async function openCanvasProxy({ frameUrl, channel, authorized, adapterDir, canvasId }) {
  const target = new URL(frameUrl);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || !target.port || target.username || target.password ||
      !channel || target.searchParams.get("embedChannel") !== channel) throw new Error("无效的画布桥接地址");
  const base = prefix + secret();
  const sockets = new Set();
  const controller = new AbortController();
  const tickets = new Map();
  const active = () => !controller.signal.aborted && authorized();
  function close() {
    if (controller.signal.aborted) return;
    controller.abort();
    tickets.clear();
    for (const socket of sockets) socket.destroy();
  }
  function forward(req, path, entry = false) {
    const headers = { ...req.headers, host: target.host, referer: `${target.origin}/` };
    for (const key of ["authorization", "proxy-authorization", "cookie", "forwarded", "x-forwarded-host", "x-forwarded-proto", "x-canvas-mcp-ticket", "x-pi-canvas-lease", "x-pi-canvas-id"]) delete headers[key];
    if (headers.origin) headers.origin = target.origin;
    if (entry || /\.css(?:\?|$)/i.test(path)) headers["accept-encoding"] = "identity";
    return http.request({ hostname: target.hostname, port: target.port, path, method: req.method, headers, signal: controller.signal, agent: false });
  }
  async function handle(req, res, url, entry) {
    const path = entry ? url.pathname : url.pathname.slice(base.length);
    if (path.startsWith("//")) return res.writeHead(403).end();
    if (path === "/__pi_canvas_capture.js") {
      const script = await readFile(join(adapterDir, "canvas-capture.js"));
      return res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(script);
    }
    const upstream = forward(req, path + url.search, entry);
    const failed = () => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) res.destroy();
      else if (entry) failPage(res, 502, "proxy");
      else res.writeHead(502).end();
    };
    upstream.on("error", failed);
    const cancel = () => upstream.destroy();
    res.on("close", cancel);
    req.on("aborted", cancel);
    upstream.on("response", remote => {
      // 只中继资源和业务头，不能让画布覆盖主站的 Cookie、安全策略或缓存设置。
      const headers = Object.fromEntries(Object.entries(remote.headers).filter(([key]) =>
        /^(content-(type|encoding|length|disposition|range|language)|location|etag|last-modified|accept-ranges|retry-after|x-nas-login-required|x-accel-buffering)$/.test(key)));
      if (entry) {
        const login = [401, 403].includes(remote.statusCode) || headers["x-nas-login-required"] !== undefined || headers.location?.includes("/__gateway/login");
        if (login || remote.statusCode !== 200 || !/^text\/html\b/i.test(headers["content-type"])) {
          remote.resume();
          return failPage(res, login ? 401 : 502, login ? "auth" : "proxy");
        }
      }
      const style = req.method === "GET" && remote.statusCode === 200 && /^text\/css\b/i.test(headers["content-type"]);
      if (entry || style) {
        delete headers["content-length"];
        delete headers.etag;
        const encoding = headers["content-encoding"];
        const decoder = encoding === "br" ? createBrotliDecompress() : ["gzip", "deflate"].includes(encoding) ? createUnzip() : null;
        if (!decoder && encoding && encoding !== "identity") { remote.resume(); return failed(); }
        delete headers["content-encoding"];
        const body = decoder || remote;
        const chunks = [];
        if (decoder) pipeline(remote, decoder, () => {});
        body.on("data", chunk => chunks.push(chunk));
        body.on("error", failed);
        body.on("end", () => {
          if (res.destroyed || res.writableEnded) return;
          const source = Buffer.concat(chunks).toString("utf8");
          const content = entry ? injectCanvas(source, base) : source.replace(/(url\(\s*["']?|@import\s+["'])\/(?!\/)/gi, `$1${base}/`);
          res.writeHead(200, headers).end(content);
        });
        return;
      }
      if (headers.location) {
        const dest = URL.parse(headers.location, new URL(path + url.search, target));
        if (dest?.origin === target.origin) headers.location = base + dest.pathname + dest.search + dest.hash;
        else delete headers.location;
      }
      // 素材、Range 视频、SSE 直接透传，不经插件 IPC 或 Base64 缓冲。
      res.writeHead(remote.statusCode, headers);
      pipeline(remote, res, () => {});
    });
    req.pipe(upstream);
  }
  function upgrade(req, socket, head, url) {
    const path = url.pathname.slice(base.length);
    if (path.startsWith("//")) return socket.destroy();
    const upstream = forward(req, path + url.search);
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => { sockets.delete(socket); upstream.destroy(); });
    upstream.on("error", () => socket.destroy());
    upstream.on("response", res => { res.resume(); socket.destroy(); });
    upstream.on("upgrade", (res, peer, rest) => {
      if (socket.destroyed || !active()) return peer.destroy();
      peer.on("error", () => socket.destroy());
      peer.once("close", () => socket.destroy());
      socket.once("close", () => peer.destroy());
      const lines = ["HTTP/1.1 101 Switching Protocols"];
      for (const [name, value] of Object.entries(res.headers)) {
        if (/^(connection|upgrade|sec-websocket-.*)$/.test(name)) lines.push(`${name}: ${value}`);
      }
      socket.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) peer.write(head);
      if (rest.length) socket.write(rest);
      socket.pipe(peer).pipe(socket);
    });
    upstream.end();
  }
  // 先确认回环端口仍属于这条画布连接，避免断线后访问复用该端口的其他服务。
  try {
    await new Promise((resolve, reject) => {
      const headers = { "x-pi-canvas-lease": channel, "x-pi-canvas-id": canvasId };
      const lease = http.get(target.origin, { agent: false, signal: controller.signal, headers }, res => {
        lease.setTimeout(0);
        if (res.headers["x-pi-canvas-lease"] !== channel) {
          res.destroy();
          return reject();
        }
        res.once("close", close);
        res.resume();
        resolve();
      });
      lease.setTimeout(5000, () => lease.destroy(new Error("画布桥接超时")));
      lease.once("error", reject);
    });
  } catch {
    close();
    throw new Error("画布连接已失效，请确认画布插件已更新并重新连接");
  }
  return {
    channel, base, active, close, handle, upgrade,
    get closed() { return controller.signal.aborted; },
    consume(ticket, url, method) {
      if (method !== "GET" || !(tickets.get(ticket) > Date.now()) || url.searchParams.get("embedChannel") !== channel ||
          !(url.pathname === "/" || /^\/canvas\/[^/]+$/.test(url.pathname))) return false;
      return tickets.delete(ticket);
    },
    entry() {
      if (!active()) throw new Error("画布连接已断开，请重新连接");
      for (const [key, expires] of tickets) if (expires <= Date.now()) tickets.delete(key);
      const token = secret();
      tickets.set(token, Date.now() + 60_000);
      const url = new URL(target);
      url.searchParams.set(ticketName, token);
      return url.pathname + url.search;
    },
  };
}

module.exports = { openCanvasProxy, isCanvasRequest, serveCanvas, upgradeCanvas };
