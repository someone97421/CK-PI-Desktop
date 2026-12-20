"use strict";
const $ = selector => document.querySelector(selector);
const form = $("form"), statusLine = $("#status"), grab = $("#grab"), frame = $("iframe");
const tab = crypto.randomUUID();
const attach = $("#attach");
let embed, channel, activeProject, hostPort, lastContext, pending = Promise.resolve();

async function post(action, value) {
  const response = await fetch(action, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(value) });
  if (!response.ok) throw new Error(await response.text());
}
function contextChanged(context, error) {
  const { projectId, projectName, pageId, selectedNodeIds = [] } = context || {};
  activeProject = projectId;
  const selection = new Set(selectedNodeIds);
  const nodes = context?.nodes?.filter(node => selection.has(node.id)) || [];
  statusLine.textContent = error || (projectId ? `${projectName || projectId} · 已选 ${selection.size}` : "选择画布项目");
  attach.disabled = grab.disabled = !selection.size;
  const update = { tab, channel, context: projectId ? { projectId, projectName, pageId, selectedNodeIds, nodes } : null };
  const snapshot = JSON.stringify(update);
  if (snapshot === lastContext) return;
  lastContext = snapshot;
  pending = pending.then(() => post("context", update)).catch(reason => { statusLine.textContent = reason.message; });
}
function display(state) {
  $("main").hidden = !!state.frameUrl;
  $("section").hidden = !state.frameUrl;
  $("output").textContent = state.error || "";
  if (channel && channel === state.channel) return;
  embed?.close();
  channel = state.channel;
  activeProject = lastContext = undefined;
  attach.disabled = grab.disabled = true;
  if (!channel) { frame.removeAttribute("src"); return; }
  statusLine.textContent = "正在打开画布…";
  embed = new CanvasEmbed(frame, state.frameUrl, channel, contextChanged, message => contextChanged(null, message));
}
form.onsubmit = async event => {
  event.preventDefault();
  const button = $("form button");
  button.disabled = true;
  button.textContent = "连接中…";
  $("output").textContent = "";
  try {
    await post("connect", Object.fromEntries(new FormData(form)));
    form.elements.password.value = "";
  } catch (error) {
    $("output").textContent = error.message;
    if (error.message.includes("NAS")) $("details").open = true;
  } finally { button.disabled = false; button.textContent = "连接"; }
};
$("#disconnect").onclick = () => post("disconnect", { channel }).catch(error => { statusLine.textContent = error.message; });
window.addEventListener("message", event => {
  if (event.source !== parent || parent === window) return;
  if (event.data?.type !== "canvas-attach-ready" || !event.ports[0]) return;
  hostPort?.close();
  hostPort = event.ports[0];
  attach.hidden = false;
  hostPort.onmessage = ({ data }) => {
    statusLine.textContent = data.ok ? "已引用到对话上下文" : "引用失败，请复制选中节点";
  };
});
attach.onclick = grab.onclick = async event => {
  const reference = event.currentTarget === attach;
  try {
    const result = await embed.call("selection.grab");
    if (!result.nodes.length) throw new Error("请先选中节点");
    if (reference) return hostPort.postMessage(result);
    await navigator.clipboard.writeText(JSON.stringify(result));
    statusLine.textContent = `已复制 ${result.nodes.length} 个节点，可粘贴到对话`;
  } catch (error) { statusLine.textContent = error.message; }
};
if (location.pathname.endsWith("/portable/")) {
  const stream = new EventSource(`events?tab=${tab}`);
  stream.addEventListener("task", event => {
    const task = JSON.parse(event.data);
    if (task.projectId !== activeProject) return;
    statusLine.textContent = task.error || ({ "card-review": "生成已结算，可验收", "card-settled": "确认单已关闭",
      "card-progress": "生成进度已更新", "card-changed": "确认单已更新" })[task.name];
  });
  stream.onmessage = event => {
    const state = JSON.parse(event.data);
    const existing = channel && channel === state.channel;
    display(state);
    lastContext = undefined;
    if (existing && embed?.port) embed.call("context.get").then(contextChanged).catch(error => contextChanged(null, error.message));
  };
  stream.onerror = () => {
    const message = "与本机插件断开，请重新打开画布面板";
    statusLine.textContent = $("output").textContent = message;
  };
} else {
  $("form button").disabled = true;
  $("form button").textContent = "请从客户端打开画布";
}
