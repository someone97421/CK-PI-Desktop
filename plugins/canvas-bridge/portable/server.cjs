"use strict";
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");
const { Workspace } = require("./workspace.cjs");
const { name, version } = require("../plugin.json");

const workspace = new Workspace();
const pending = new Map();
const uri = "ui://canvas-bridge/workspace.html";
const panelMeta = { ui: { resourceUri: uri }, "com.google.antigravity/ui": { entrypoints: [{ type: "aux_pane", title: "画布" }] } };
const resource = { uri, name: "画布", mimeType: "text/html;profile=mcp-app" };
const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
const rpcError = (code, message) => Object.assign(new Error(message), { rpcCode: code });
let initialized = false;
let embedded = false;

// 原生 MCP Apps 和普通浏览器共用同一面板，登录信息不经过工具参数。
function app() {
  const text = `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
<style>body{margin:0}iframe{border:0;width:100%;height:100vh;display:block}</style>
<iframe src="${workspace.url}" title="画布" allow="clipboard-write; fullscreen"></iframe>
<script>
const frame=document.querySelector('iframe');
const request=(method,params,id)=>parent.postMessage({jsonrpc:'2.0',method,params,...(id===undefined?{}:{id})},'*');
let canAttach=false, port;
function bind(){
  if(!canAttach) return;
  port?.close();
  const pair=new MessageChannel();
  port=pair.port1;
  port.onmessage=({data})=>request('ui/update-model-context',{content:[{type:'text',text:JSON.stringify(data)}]},2);
  frame.contentWindow.postMessage({type:'canvas-attach-ready'},'${workspace.origin}',[pair.port2]);
}
addEventListener('message',({source,data})=>{
  if(source!==parent || data?.jsonrpc!=='2.0') return;
  if(data.id===1 && data.result){
    request('ui/notifications/initialized',{});
    canAttach=!!data.result.hostCapabilities?.updateModelContext;
    bind();
  }
  if(data.id===2) port?.postMessage({ok:!!data.result});
});
frame.onload=bind;
request('ui/initialize',{appInfo:{name:'canvas-bridge',version:'${version}'},appCapabilities:{},protocolVersion:'2026-01-26'},1);
</script></html>`;
  return { ...resource, text, _meta: { ui: { csp: { frameDomains: [workspace.origin] } } } };
}

async function dispatch(method, params, signal) {
  if (method === "ping") return {};
  if (method === "initialize") {
    if (initialized) throw rpcError(-32600, "连接已经初始化");
    initialized = true;
    const client = params.clientInfo?.name || "mcp";
    // Codex 在浏览器打开本机面板，不再在对话中重复加载 iframe。
    embedded = !/codex/i.test(client);
    try { await workspace.start(client, () => send({ method: "notifications/tools/list_changed" })); }
    catch (error) { initialized = false; throw error; }
    return { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      capabilities: { tools: { listChanged: true }, ...(embedded ? { resources: {} } : {}) }, serverInfo: { name, version } };
  }
  if (!workspace.url) throw rpcError(-32600, "请先初始化连接");
  switch (method) {
    case "tools/list":
      if (workspace.restoring) await Promise.race([workspace.restoring, delay(2500, undefined, { ref: false })]);
      workspace.listed = true;
      return { tools: Array.from(workspace.tools.values(), tool =>
        embedded && tool.name === "canvas_open" ? { ...tool, _meta: panelMeta } : tool) };
    case "resources/list": return { resources: embedded ? [resource] : [] };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "resources/read":
      if (!embedded || params.uri !== uri) throw rpcError(-32002, "未找到资源");
      return { contents: [app()] };
    case "tools/call":
      if (!workspace.tools.has(params.name)) throw rpcError(-32602, "未知画布工具");
      try { return await workspace.call(params.name, params.arguments || {}, signal); }
      catch (error) { return { isError: true, content: [{ type: "text", text: error.message }] }; }
    default: throw rpcError(-32601, "未提供此方法");
  }
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", async line => {
  if (!line.trim()) return;
  let data;
  try { data = JSON.parse(line); }
  catch { return send({ id: null, error: { code: -32700, message: "无效 JSON" } }); }
  if (data?.jsonrpc !== "2.0" || typeof data.method !== "string") return send({ id: null, error: { code: -32600, message: "无效请求" } });
  const { method, id } = data;
  const params = data.params ?? {};
  if (id == null) {
    if (method === "notifications/cancelled") pending.get(params.requestId)?.abort();
    return;
  }
  const controller = new AbortController();
  pending.set(id, controller);
  try {
    const result = await dispatch(method, params, controller.signal);
    if (!controller.signal.aborted) send({ id, result });
  } catch (error) {
    if (!controller.signal.aborted) send({ id, error: { code: error.rpcCode ?? -32603, message: error.message } });
  } finally { pending.delete(id); }
});
input.on("close", () => {
  for (const controller of pending.values()) controller.abort();
  workspace.close();
});
