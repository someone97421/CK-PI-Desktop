"use strict";

const http = require("node:http");
const { randomBytes } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const { pipeline } = require("node:stream");
const { createBrotliDecompress, createUnzip } = require("node:zlib");

const secret = () => randomBytes(32).toString("base64url");
const capturePath = "/__pi_canvas_capture.js";
const ticketName = "__piCanvasTicket";

// 每个视图独立来源，画布的绝对路径、动态导入、路由和 WebSocket 无需改写。
// 目标只来自宿主已登录的画布连接，不能由浏览器在请求中指定。
async function openCanvasProxy({ frameUrl, channel, request, authorized, adapterDir, canvasId, sidepanel }) {
  const target = new URL(frameUrl);
  if (target.protocol !== "http:" || target.hostname !== "127.0.0.1" || !target.port || target.username || target.password ||
      !channel || target.searchParams.get("embedChannel") !== channel) throw new Error("无效的画布桥接地址");
  const parent = new URL(`http://${request.headers.host}`);
  const sockets = new Set();
  const controller = new AbortController();
  const session = secret();
  const cookieName = `pi_canvas_${canvasId}`;
  const cookie = `${cookieName}=${session}`;
  const partitioned = sidepanel && ["localhost", "127.0.0.1", "[::1]"].includes(parent.hostname);
  const attributes = `Path=/; HttpOnly; ${partitioned ? "SameSite=None; Secure; Partitioned" : "SameSite=Strict"}`;
  const tickets = new Map();
  let origin;
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" }).end("画布代理连接失败，请重新连接");
      else res.destroy();
    });
  });
  function close() {
    if (controller.signal.aborted) return;
    controller.abort();
    tickets.clear();
    server.close();
    for (const socket of sockets) socket.destroy();
  }
  function active(req) {
    return !controller.signal.aborted && authorized() && `http://${req.headers.host}` === origin &&
      req.url?.startsWith("/") && !req.url.startsWith("//") && !req.url.includes("\\");
  }
  function authenticated(req) {
    return (!req.headers.origin || req.headers.origin === origin) && (req.headers.cookie || "").split(/;\s*/).includes(cookie);
  }
  function forward(req, upgrade) {
    const headers = { ...req.headers, host: target.host, referer: `${target.origin}/` };
    for (const key of ["authorization", "proxy-authorization", "cookie", "forwarded", "x-forwarded-host", "x-forwarded-proto", "x-canvas-mcp-ticket", "x-pi-canvas-lease"]) delete headers[key];
    if (headers.origin) headers.origin = target.origin;
    if (!upgrade && new URL(req.url, origin).searchParams.get("embedChannel") === channel) headers["accept-encoding"] = "identity";
    return http.request({ hostname: target.hostname, port: target.port, path: req.url, method: req.method, headers, signal: controller.signal, agent: false });
  }
  async function handle(req, res) {
    if (!active(req)) return res.writeHead(403).end();
    const url = new URL(req.url, origin);
    const ticket = url.searchParams.get(ticketName);
    if (ticket) {
      const expires = tickets.get(ticket);
      tickets.delete(ticket);
      if (req.method !== "GET" || !(expires > Date.now()) || url.searchParams.get("embedChannel") !== channel) return res.writeHead(403).end();
      url.searchParams.delete(ticketName);
      // 不将入口票据继续带给画布、资源请求或浏览器路由。
      return res.writeHead(303, { Location: url.pathname + url.search, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        "Set-Cookie": `${cookie}; ${attributes}; Max-Age=21600` }).end();
    }
    if (!authenticated(req)) return res.writeHead(403).end();
    if (url.pathname === capturePath) {
      const script = await readFile(join(adapterDir, "canvas-capture.js"));
      return res.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-store" }).end(script);
    }
    const upstream = forward(req, false);
    upstream.on("error", () => {
      if (res.headersSent) res.destroy();
      else res.writeHead(502).end();
    });
    const cancel = () => upstream.destroy();
    res.on("close", cancel);
    req.on("aborted", cancel);
    upstream.on("response", remote => {
      const headers = { ...remote.headers };
      for (const key of ["connection", "transfer-encoding", "keep-alive", "set-cookie", "access-control-allow-origin", "access-control-allow-credentials"]) delete headers[key];
      headers["referrer-policy"] = "no-referrer";
      if (headers.location) {
        try {
          const dest = new URL(headers.location, new URL(req.url, target));
          if (dest.origin === target.origin) headers.location = origin + dest.pathname + dest.search + dest.hash;
          else delete headers.location;
        } catch { delete headers.location; }
      }
      if (req.method === "GET" && /^text\/html\b/i.test(headers["content-type"]) && url.searchParams.get("embedChannel") === channel) {
        delete headers["content-length"];
        delete headers.etag;
        headers["cache-control"] = "no-store";
        const encoding = headers["content-encoding"];
        const decoder = encoding === "br" ? createBrotliDecompress() : ["gzip", "deflate"].includes(encoding) ? createUnzip() : null;
        if (decoder) delete headers["content-encoding"];
        const body = decoder || remote;
        const chunks = [];
        if (decoder) pipeline(remote, decoder, error => { if (error) res.destroy(); });
        body.on("data", chunk => chunks.push(chunk));
        body.on("error", () => res.destroy());
        body.on("end", () => {
          const bytes = Buffer.concat(chunks);
          if (!decoder && encoding && encoding !== "identity") return res.writeHead(remote.statusCode, headers).end(bytes);
          const html = bytes.toString("utf8");
          const script = `<script type="module" src="${capturePath}"></script>`;
          const head = /<head\b[^>]*>/i;
          res.writeHead(remote.statusCode, headers).end(head.test(html) ? html.replace(head, tag => tag + script) : html + script);
        });
        return;
      }
      // 素材、Range 视频、SSE 均直接透传，不经插件 IPC 或 Base64 缓冲。
      res.writeHead(remote.statusCode, headers);
      pipeline(remote, res, () => {});
    });
    req.pipe(upstream);
  }
  server.on("upgrade", (req, socket, head) => {
    if (!active(req) || !authenticated(req) || req.headers.origin !== origin) return socket.destroy();
    const upstream = forward(req, true);
    upstream.on("error", () => socket.destroy());
    upstream.on("response", res => { res.resume(); socket.destroy(); });
    upstream.on("upgrade", (res, peer, rest) => {
      if (socket.destroyed || !active(req)) return peer.destroy();
      peer.on("error", () => socket.destroy());
      peer.once("close", () => socket.destroy());
      socket.once("close", () => peer.destroy());
      const lines = ["HTTP/1.1 101 Switching Protocols"];
      for (const [name, value] of Object.entries(res.headers)) {
        if (name !== "set-cookie") lines.push(`${name}: ${value}`);
      }
      socket.write(lines.join("\r\n") + "\r\n\r\n");
      if (head.length) peer.write(head);
      if (rest.length) socket.write(rest);
      socket.pipe(peer).pipe(socket);
    });
    socket.once("close", () => upstream.destroy());
    upstream.end();
  });
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, request.socket.localAddress, () => { server.off("error", reject); resolve(); });
  });
  server.on("error", close);
  origin = `http://${parent.hostname}:${server.address().port}`;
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
    channel, close,
    get closed() { return controller.signal.aborted; },
    clearCookie: `${cookieName}=; ${attributes}; Max-Age=0`,
    entry() {
      if (controller.signal.aborted) throw new Error("画布连接已断开，请重新连接");
      for (const [key, expires] of tickets) if (expires <= Date.now()) tickets.delete(key);
      const token = secret();
      tickets.set(token, Date.now() + 60_000);
      const url = new URL(target.pathname + target.search, origin);
      url.searchParams.set(ticketName, token);
      return url.href;
    },
  };
}

module.exports = { openCanvasProxy };
