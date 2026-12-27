import type { BrowserState, PluginReferenceOffer } from "@pi-desktop/shared";

type Target = { sessionId: string; width: number; height: number } & (
  | { surface: "canvas"; clientId: string; tabId?: never; location?: never }
  | { surface?: never; tabId?: string; location?: string }
);
type StreamState = BrowserState & { canvasOffer?: PluginReferenceOffer; canvasDrag?: boolean };
type BrowserEvents = {
  onState: (state: StreamState | null, tabId: string) => void;
  onFrame: (jpeg: Blob, width: number, height: number) => Promise<void>;
  onError: (message: string) => void;
};
type Packet = { id: number; state: StreamState | null; tabId?: string; width: number; height: number; error?: string };
let connection: WebSocket | undefined;
let supported = false;
let serial = 0;
const handlers = new Map<number, (packet: Packet, image?: Blob) => void>();

export function bindBrowserTransport(ws: WebSocket, enabled: boolean) {
  supported = enabled;
  connection = ws;
  ws.addEventListener("close", () => {
    if (connection !== ws) return;
    connection = undefined;
    for (const [id, receive] of handlers) receive({ id, state: null, width: 0, height: 0, error: "WebSocket disconnected" });
    handlers.clear();
  }, { once: true });
}

export function receiveBrowserPacket(packet: Packet | ArrayBuffer) {
  if (!(packet instanceof ArrayBuffer)) return handlers.get(packet.id)?.(packet);
  const length = new DataView(packet).getUint32(0);
  const header: Packet = JSON.parse(new TextDecoder().decode(new Uint8Array(packet, 4, length)));
  handlers.get(header.id)?.(header, new Blob([new Uint8Array(packet, 4 + length)], { type: "image/jpeg" }));
}

export function connectRemoteBrowser({ sessionId, ...target }: Target, events: BrowserEvents) {
  const ws = connection;
  if (!supported) throw new Error("请更新局域网远控插件 / Update the LAN remote plugin");
  if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error("WebSocket disconnected");
  const id = ++serial;
  let tabId = target.tabId;
  const send = (request: Record<string, unknown>) => {
    if (!handlers.has(id) || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify({ type: "browser-stream", id, sessionId, request }));
    return true;
  };
  const close = () => {
    send({ action: "stop" });
    handlers.delete(id);
  };
  handlers.set(id, async (packet, image) => {
    if (packet.error) return events.onError(packet.error);
    tabId ??= packet.tabId;
    if (!tabId) return events.onError("Missing browser tab");
    events.onState(packet.state, tabId);
    if (image) await events.onFrame(image, packet.width, packet.height);
    send({ action: "next" });
  });
  send({ action: "start", ...target });
  return { send, close };
}
