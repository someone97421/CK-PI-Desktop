import type {
  Cursor, PointingBridge, RecorderCommand, RecorderSettings, Region, SidepanelVoiceRequest,
} from "../../electron/shared/voice-pointing";

type Frame = { cursor: Cursor; region: Region; crop: string; overview?: string };
type VoiceMessage = { type: "voice-result"; requestId: number; result?: unknown; error?: string }
  | { type: "voice-event"; command: RecorderCommand } | { type: "voice-event"; settings: RecorderSettings };
const decode = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));

// 一个连接只服务自己的侧栏，断线时不把未完成的请求重放到下一条连接。
export function sidepanelVoice(socket: WebSocket, settings: RecorderSettings) {
  let sequence = 0;
  let recording = 0;
  let closed = false;
  const listeners = new Set<(command: RecorderCommand) => void>();
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  function request<T>(request: SidepanelVoiceRequest) {
    return new Promise<T>((resolve, reject) => {
      if (closed || socket.readyState !== WebSocket.OPEN) throw new Error("侧栏已断开");
      const requestId = ++sequence;
      socket.send(JSON.stringify({ type: "voice", requestId, request }));
      pending.set(requestId, { resolve: value => resolve(value as T), reject });
    });
  }
  const bridge: PointingBridge = {
    settings,
    claimRecorder({ id, held }) {
      recording = id;
      return request<boolean>({ action: "claim", id, held });
    },
    releaseRecorder(id) {
      if (id !== recording) return;
      recording = 0;
      if (!closed) void request({ action: "end", id }).catch(() => socket.close());
    },
    cursor: () => request<Cursor>({ action: "cursor", id: recording }),
    async frame(previous, locator) {
      const frame = await request<Frame>({ action: "frame", id: recording, previous, locator });
      return { cursor: frame.cursor, region: frame.region, crop: decode(frame.crop),
        overview: frame.overview ? decode(frame.overview) : undefined };
    },
    onRecorderCommand(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setRecorderStatus() {}, // 预览属于侧栏，宠物空闲时仍控制桌面草稿。
  };
  return {
    bridge,
    receive(message: VoiceMessage) {
      if (closed) return;
      if (message.type === "voice-result") {
        const entry = pending.get(message.requestId);
        pending.delete(message.requestId);
        if (message.error) entry?.reject(new Error(message.error));
        else entry?.resolve(message.result);
      } else if ("settings" in message) {
        bridge.settings = message.settings;
        window.dispatchEvent(new Event("pi-desktop:voice-settings"));
      } else {
        for (const listener of listeners) listener(message.command);
      }
    },
    close() {
      closed = true;
      if (recording) {
        const command = { action: "stop", id: recording } as const;
        for (const listener of listeners) listener(command);
      }
      for (const entry of pending.values()) entry.reject(new Error("侧栏已断开"));
      pending.clear();
    },
  };
}
