"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { once } = require("node:events");
const { createHash, randomUUID } = require("node:crypto");
const { CanvasConnection } = require("../connection.cjs");
const { addressOf } = require("../store.cjs");
const { definitions, execute, json } = require("./tools.cjs");
const { subscribe } = require("../card-events.cjs");
const { generationKey } = require("../generation.cjs");
const { structured } = require("../operations.cjs");

const files = new Map([["/portable/", "index.html"], ["/portable/panel.js", "panel.js"], ["/panel/embed.js", "../panel/embed.js"]]);

class Workspace {
  tabs = new Map();
  tools = definitions([]);
  server = http.createServer((req, res) => {
    this.serve(req, res).catch(error => {
      if (res.headersSent) res.destroy();
      else res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end(error.message);
    });
  });
  async start(client, notify) {
    this.notify = notify;
    const profile = createHash("sha256").update(client).digest("hex").slice(0, 16);
    this.file = path.join(os.homedir(), ".canvas-bridge", `${profile}.json`);
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    this.origin = `http://127.0.0.1:${this.server.address().port}`;
    this.url = `${this.origin}/portable/`;
    if (fs.existsSync(this.file)) {
      this.restoring = Promise.resolve().then(() => this.connect(JSON.parse(fs.readFileSync(this.file, "utf8")), true))
        .catch(error => { this.error = `未能恢复连接：${error.message}`; this.broadcast(); });
    }
  }
  async connect(input, restoring = false) {
    const profile = { address: addressOf(input.address), username: input.username?.trim() || "", password: input.password || "", kind: "auto" };
    this.pending?.close();
    const candidate = this.pending = new CanvasConnection(profile);
    try {
      await candidate.connect(restoring ? input.token : undefined);
      candidate.controller.signal.throwIfAborted();
      const tools = definitions(candidate.tools);
      if (restoring || input.remember) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        const temp = `${this.file}.${randomUUID()}.tmp`;
        fs.writeFileSync(temp, JSON.stringify({ ...profile, token: candidate.token }), { mode: 0o600 });
        fs.renameSync(temp, this.file);
      } else fs.rmSync(this.file, { force: true });
      this.connection?.close();
      this.connection = candidate;
      this.tools = tools;
      this.error = undefined;
      this.broadcast();
      if (!restoring || this.listed) this.notify();
    } catch (error) {
      if (restoring && this.pending !== candidate) return;
      candidate.close();
      throw error;
    } finally { if (this.pending === candidate) this.pending = null; }
  }
  updateContext() {
    const pages = [...this.tabs.values()].map(tab => tab.context).filter(Boolean);
    if (this.connection) this.connection.context = pages.length === 1 ? pages[0] : null;
    return pages;
  }
  send(tab) {
    const state = { channel: this.connection?.channel, frameUrl: this.connection?.frameUrl, error: this.error };
    tab.response.write(`data: ${JSON.stringify(state)}\n\n`);
  }
  broadcast() {
    for (const tab of this.tabs.values()) { tab.context = null; this.send(tab); }
  }
  async serve(req, res) {
    res.setHeader("cache-control", "no-store");
    if (req.headers.host !== new URL(this.origin).host) return res.writeHead(400).end();
    const { pathname, searchParams } = new URL(req.url, this.origin);
    if (req.method === "GET" && files.has(pathname)) {
      const file = files.get(pathname);
      const mime = file.endsWith(".js") ? "text/javascript" : "text/html";
      const bytes = await fs.promises.readFile(path.resolve(__dirname, file));
      return res.writeHead(200, { "content-type": `${mime}; charset=utf-8` }).end(bytes);
    }
    if (req.method === "GET" && pathname === "/portable/events") {
      const key = searchParams.get("tab");
      const tab = { response: res, context: null };
      this.tabs.set(key, tab);
      this.updateContext();
      res.on("close", () => {
        if (this.tabs.get(key) === tab) this.tabs.delete(key);
        this.updateContext();
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      return this.send(tab);
    }
    if (req.method !== "POST" || req.headers.origin !== this.origin) return res.writeHead(403).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (pathname === "/portable/connect") {
      await this.connect(body);
    } else if (!this.connection || body.channel !== this.connection.channel) {
      throw new Error("连接已切换，请刷新画布");
    } else if (pathname === "/portable/context") {
      const tab = this.tabs.get(body.tab);
      if (!tab) throw new Error("画布页面已断开");
      tab.context = body.context;
      this.updateContext();
    } else if (pathname === "/portable/disconnect") {
      fs.rmSync(this.file, { force: true });
      this.connection.close();
      this.connection = null;
      this.tools = definitions([]);
      this.broadcast();
      this.notify();
    } else return res.writeHead(404).end();
    res.writeHead(204).end();
  }
  async call(name, args, signal) {
    if (name === "canvas_open") {
      return json({ url: this.url, connected: !!this.connection, restoring: !!this.pending,
        pages: this.updateContext(), projectId: this.connection?.context?.projectId });
    }
    const connection = this.connection;
    if (!connection) throw new Error(`请在本机面板连接画布：${this.url}`);
    const tool = this.tools.get(name);
    const projectId = args.projectId || connection.context?.projectId;
    const result = await execute(connection, tool, args, signal);
    if (connection === this.connection && !result.isError && (name === "canvas_prepare_generation" || name === "canvas_quick_create_node")) {
      const data = structured(result)?.data;
      const card = name === "canvas_prepare_generation" ? data : data?.generation;
      const workSessionId = data?.workSessionId || args.workSessionId;
      if (projectId && workSessionId && card?.status === "pending" && card.id && connection.tools.some(t => t.name === "canvas_card_reviews")) {
        const key = generationKey(connection, projectId, workSessionId, card.id);
        subscribe(connection, null, projectId, workSessionId, [key], event => {
          for (const tab of this.tabs.values()) {
            if (tab.context?.projectId !== projectId) continue;
            tab.response.write(`event: task\ndata: ${JSON.stringify({ projectId, workSessionId, ...event })}\n\n`);
          }
        });
      }
    }
    return result;
  }
  close() {
    this.pending?.close();
    this.connection?.close();
    this.server.close();
    this.server.closeAllConnections();
  }
}
module.exports = { Workspace };
