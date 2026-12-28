"use strict";

const { randomUUID } = require("node:crypto");
const { rm } = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { WebSocket, WebSocketServer } = require("ws");
const { createBrowseBridge } = require("../browse-bridge.cjs");

// 分配的端口仅在宿主回环上使用，不参与对外地址推导。
function loopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

function validId(id) { return typeof id === "string" && /^[a-zA-Z0-9_-]{16,80}$/.test(id); }

function createBrowseExtensions({ dataDir, connections, inFlight, activeConnection, sendWs, route, log }) {
  const upgrades = new WebSocketServer({ noServer: true, clientTracking: false, perMessageDeflate: false });
  const leases = new Map();
  const devices = () => Array.from(leases.values()).filter(item => item.online)
    .map(({ browserId, label }) => ({ browserId, label }));
  const broadcast = (message) => {
    for (const conn of connections) if (conn.deviceId && !conn.authTimer && activeConnection(conn)) sendWs(conn, message);
  };
  const changed = () => broadcast({ type: "browse-devices", devices: devices() });

  function close(conn) {
    conn.browseTicket = null;
    conn.browseLease?.close();
    conn.browseId = null;
  }

  async function receive(conn, message) {
    const { browserId, sessionId, requestId } = message;
    if (message.type === "browse-disconnect") {
      if (browserId === conn.browseId) close(conn);
      return;
    }
    if (message.type === "browse-connect") {
      if (!validId(browserId)) return;
      if (conn.browseId !== browserId) close(conn);
      conn.browseId = browserId;
      const ticket = randomUUID();
      const label = typeof message.label === "string" ? message.label.trim().slice(0, 80) : "";
      conn.browseTicket = { ticket, label: label || "Chrome", expires: Date.now() + 30_000 };
      sendWs(conn, { type: "browse-ticket", ticket, browserId });
      return;
    }
    const reply = { type: "browse-route", requestId };
    try {
      if (typeof sessionId !== "string" || !sessionId.trim()) throw new Error("会话无效");
      const bind = message.action === "bind";
      // 首条消息可先记住本连接的浏览器；只有握手完成的租约才能执行工具。
      const ownSource = message.automatic === true && validId(browserId) &&
        (browserId === conn.browseId || browserId === conn.referenceBrowserId);
      if (bind && browserId !== null && !ownSource && !leases.get(browserId)?.online) throw new Error("所选浏览器未连接");
      // 网页只提交设备标识。端口、私有目录与上下线通知只由下方的连接生命周期决定。
      const result = await route(bind ? { action: "bind", sessionId, browserId, automatic: message.automatic === true }
        : { action: "get", sessionId });
      if (activeConnection(conn)) sendWs(conn, { ...reply, result });
      if (bind) broadcast({ type: "browse-binding", sessionId, result });
    } catch (error) {
      sendWs(conn, { ...reply, error: error.message });
    }
  }

  function upgrade(req, socket, head) {
    upgrades.handleUpgrade(req, socket, head, ws => {
      const timer = setTimeout(() => ws.terminate(), 10_000);
      ws.on("error", () => ws.terminate());
      ws.once("close", () => clearTimeout(timer));
      ws.once("message", (data, binary) => {
        clearTimeout(timer);
        let ticket;
        try { if (!binary && data.length < 1024) ticket = JSON.parse(data.toString()).ticket; } catch { /* 非法票据 */ }
        const owner = typeof ticket === "string" && [...connections].find(c => c.browseTicket?.ticket === ticket);
        if (!owner || !activeConnection(owner) || owner.browseTicket.expires <= Date.now()) return ws.close(4401, "expired ticket");
        const { label } = owner.browseTicket;
        owner.browseTicket = null;
        attach(owner, ws, label, req.headers.origin);
      });
    });
  }

  function attach(owner, ws, label, origin) {
    const browserId = owner.browseId;
    const leaseId = randomUUID();
    const home = path.join(dataDir, "remote-browse", leaseId);
    const lease = { browserId, label, online: false, close: dispose };
    leases.get(browserId)?.close();
    leases.set(browserId, lease);
    owner.browseLease = lease;
    let relay, upstream, registering, closed = false, alive = true;
    const timeout = setTimeout(dispose, 35_000);
    const heartbeat = setInterval(() => {
      if (!alive || !activeConnection(owner) || ws.readyState !== WebSocket.OPEN) return dispose();
      alive = false;
      ws.ping();
    }, 20_000);
    ws.on("pong", () => { alive = true; });
    ws.once("close", dispose);
    const opening = open().catch(error => {
      if (!closed) log(`Browse 连接失败：${error.message}`);
      dispose();
    });

    function dispose() {
      if (closed) return;
      closed = true;
      clearTimeout(timeout);
      clearInterval(heartbeat);
      if (owner.browseLease === lease) owner.browseLease = null;
      if (leases.get(browserId) === lease) leases.delete(browserId);
      if (ws.readyState !== WebSocket.CLOSING) ws.terminate();
      upstream?.terminate();
      if (lease.online) changed();
      const cleanup = (async () => {
        const stopping = relay?.stop();
        if (registering) {
          await registering.catch(() => {});
          await route({ action: "offline", browserId, leaseId }).catch(error => log(`Browse 下线失败：${error.message}`));
        }
        await Promise.all([opening, stopping]);
        await rm(home, { recursive: true, force: true });
      })();
      inFlight.add(cleanup);
      void cleanup.catch(error => log(`Browse 连接清理失败：${error.message}`)).finally(() => inFlight.delete(cleanup));
    }

    async function open() {
      const port = await loopbackPort();
      if (closed) return;
      relay = createBrowseBridge({ port, home });
      const { code } = await relay.mintPairingCode();
      if (closed || !activeConnection(owner)) return dispose();
      upstream = new WebSocket(`ws://127.0.0.1:${port}/extension`, { origin, perMessageDeflate: false });
      upstream.once("error", dispose);
      upstream.once("close", (code, reason) => {
        if (ws.readyState === WebSocket.OPEN && code >= 4000 && code < 5000) ws.close(code, reason);
        dispose();
      });
      upstream.once("open", () => {
        if (closed || !activeConnection(owner)) return dispose();
        ws.send(JSON.stringify({ type: "browse-ready", code, port }));
      });
      upstream.on("message", (data, binary) => forward(upstream, ws, data, binary));
      ws.on("message", (data, binary) => {
        if (!forward(ws, upstream, data, binary) || registering || binary) return;
        let message;
        try { message = JSON.parse(data.toString()); } catch { return dispose(); }
        if (message?.method !== "ready") return;
        registering = route({ action: "online", browserId, leaseId, port });
        registering.then(() => {
          if (closed) return;
          clearTimeout(timeout);
          lease.online = true;
          changed();
        }, dispose);
      });
    }

    function forward(from, to, data, binary) {
      if (closed || !activeConnection(owner) || to.readyState !== WebSocket.OPEN) return dispose();
      // 由慢的一端施加背压；断线时丢弃待确认帧，不重放浏览器操作。
      from.pause();
      to.send(data, { binary }, error => {
        if (error) dispose();
        else if (!closed) from.resume();
      });
      return true;
    }
  }
  return { close, devices, receive, upgrade };
}

module.exports = { createBrowseExtensions };
