import { IPC } from "@pi-desktop/shared";

export type BrowseTargets = {
  devices: { browserId: string; label: string }[];
  selected: string | null;
  bound: boolean;
  current: string | null;
};
type Binding = { browserId: string | null; bound: boolean };
type Listener = (state: BrowseTargets) => void;
type Reply = { resolve: (result: Binding) => void; reject: (reason: Error) => void };
const listeners = new Map<Listener, string | null>();
const bindings = new Map<string, Binding>();
const pending = new Map<number, Reply>();
let sequence = 0;
let connection: { ws: WebSocket; id: string; peer: Window; origin: string; referenceBrowserId?: string } | undefined;
let devices: BrowseTargets["devices"] = [];
let current: string | null = null;
let draft: Binding | undefined;

function notify() {
  for (const [listener, session] of listeners) {
    const route = session ? newSessions.get(session) ?? bindings.get(session) : draft;
    if (session && !route) continue;
    listener({ devices, current, selected: route?.bound ? route.browserId : current, bound: !!route?.bound });
  }
}

function request(sessionId: string, browserId?: string | null, automatic = false): Promise<Binding> {
  const ws = connection?.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("远控连接已断开"));
  const requestId = ++sequence;
  return new Promise<Binding>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("浏览器绑定请求超时")), 10_000);
    pending.set(requestId, { resolve: result => { clearTimeout(timer); resolve(result); },
      reject: error => { clearTimeout(timer); reject(error); } });
    ws.send(JSON.stringify({ type: "browse-route", requestId, sessionId, browserId, automatic,
      action: browserId === undefined ? "get" : "bind" }));
  }).then(result => {
    bindings.set(sessionId, result);
    notify();
    return result;
  }).finally(() => pending.delete(requestId));
}

function refresh(sessionId: string | null) {
  if (!connection) return;
  if (sessionId) void request(sessionId).catch(error => console.warn("读取浏览器绑定失败", error));
  else notify();
}

export function watchBrowseTargets(sessionId: string | null, listener: Listener) {
  listeners.set(listener, sessionId);
  refresh(sessionId);
  return () => { listeners.delete(listener); };
}

export async function selectBrowseTarget(sessionId: string | null, browserId: string | null) {
  if (sessionId) {
    await request(sessionId, browserId);
    newSessions.delete(sessionId);
    notify();
  } else {
    draft = { bound: true, browserId };
    notify();
  }
}

// 草稿建会话和首条消息是两次 IPC，按返回的会话 ID 交接选择，不跟随之后的焦点变化。
const newSessions = new Map<string, Binding>();
// 跨机侧栏先推送标签页、后完成控制握手。这里只记录来源，不能据此宣告设备在线。
export function noteBrowseSource(ws: WebSocket, browserId: string | undefined) {
  if (!connection || connection.ws !== ws || connection.peer === window || !browserId) return;
  if (!/^[a-zA-Z0-9_-]{16,80}$/.test(browserId)) return;
  connection.referenceBrowserId = browserId;
  if (current === browserId) return;
  current = browserId;
  notify();
}

// 只信任用户从标签页列表中实际点选的来源，不从对话文本解析设备 ID。
export function suggestBrowseTarget(sessionId: string | null, { browserId }: { sourceId: string; browserId?: string }) {
  if (!browserId || (browserId !== current && !devices.some(device => device.browserId === browserId))) return;
  if (sessionId) {
    if (bindings.get(sessionId)?.bound !== false || newSessions.has(sessionId)) return;
    newSessions.set(sessionId, { bound: true, browserId });
  } else draft ??= { bound: true, browserId };
  notify();
}

export function acceptBrowseSession(value: unknown) {
  const id = (value as { session?: { id?: string } } | undefined)?.session?.id;
  if (!id || !draft || /^(remote|native-pi):/.test(id)) return;
  newSessions.set(id, draft);
  draft = undefined;
}

export async function prepareBrowsePrompt(channel: string, input: unknown) {
  if (channel !== IPC.invoke.agentPrompt) return;
  const id = (input as { sessionId?: string } | undefined)?.sessionId;
  if (!id || /^(remote|native-pi):/.test(id)) return;
  const initial = newSessions.get(id);
  if (initial) {
    await request(id, initial.browserId, true);
    newSessions.delete(id);
    notify();
  } else if (current && !bindings.get(id)?.bound) {
    await request(id, current, true);
  }
}

function post(type: string, payload: object = {}) {
  if (!connection) return;
  const { peer, origin, id } = connection;
  peer.postMessage({ type: `pi-desktop:browse-${type}`, connectionId: id, ...payload }, origin);
}

function onPageMessage(event: MessageEvent) {
  if (!connection || event.source !== connection.peer || event.origin !== connection.origin) return;
  const message = event.data;
  if (message?.type === "pi-desktop:browse-probe") return post("available");
  if (message?.connectionId !== connection.id || connection.ws.readyState !== WebSocket.OPEN) return;
  const { browserId, label } = message;
  if (typeof browserId !== "string" || !/^[a-zA-Z0-9_-]{16,80}$/.test(browserId)) return;
  if (message.type === "pi-desktop:browse-connect") {
    current = browserId;
    connection.ws.send(JSON.stringify({ type: "browse-connect", browserId, label }));
  } else if (message.type === "pi-desktop:browse-disconnect" && current === browserId) {
    current = connection.referenceBrowserId ?? null;
    connection.ws.send(JSON.stringify({ type: "browse-disconnect", browserId }));
  } else return;
  notify();
}

export function connectBrowse(ws: WebSocket, id: string, extensionOrigin: string | null, initial: BrowseTargets["devices"]) {
  current = null;
  connection = { ws, id, peer: extensionOrigin ? parent : window, origin: extensionOrigin ?? location.origin };
  devices = initial;
  bindings.clear();
  window.addEventListener("message", onPageMessage);
  post("available");
  for (const session of new Set(listeners.values())) refresh(session);
  ws.addEventListener("close", () => {
    if (connection?.ws !== ws) return;
    window.removeEventListener("message", onPageMessage);
    connection = undefined;
    for (const { reject } of pending.values()) reject(new Error("远控连接已断开"));
    devices = [];
    current = null;
    notify();
  });
}

export function receiveBrowse(ws: WebSocket, frame: {
  type: string; requestId: number; result: Binding; error?: string; sessionId: string;
  devices: BrowseTargets["devices"]; browserId: string; ticket: string;
}) {
  if (connection?.ws !== ws) return;
  switch (frame.type) {
    case "browse-ticket":
      if (current === frame.browserId) post("ticket", { browserId: current, ticket: frame.ticket });
      break;
    case "browse-route": {
      const reply = pending.get(frame.requestId);
      if (frame.error) reply?.reject(new Error(frame.error));
      else reply?.resolve(frame.result);
      break;
    }
    case "browse-binding":
      bindings.set(frame.sessionId, frame.result);
      notify();
      break;
    case "browse-devices":
      devices = frame.devices;
      notify();
      break;
  }
}
