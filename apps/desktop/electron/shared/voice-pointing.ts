import type { VoiceBinding } from "./voice-shortcut";

export const VOICE_FLOAT = "voice:float";
export type VoiceFloatState = {
  phase: "recording" | "preparing" | "preview" | "sending" | "error";
  seconds: number; peaks: number[]; title: string; zh: boolean;
  theme: "light" | "dark";
  images?: number; error?: string; pointing?: boolean;
};
export type VoiceFloatAction = "stop" | "send" | "cancel" | "drag-start" | "drag-move" | "drop" | "drag-cancel";
export type VoiceGlobalCommand = { action: "down" | "up"; background: boolean } |
  { action: VoiceFloatAction; point?: Point } | { action: "support"; supported: boolean };

// 原生 IPC 不进入远控调用表；同机侧栏通过已登录的专用连接转接。
export const VOICE_POINTING = "voice:pointing";
export const VOICE_RECORDER = "voice:recorder";
export type RecorderState = "idle" | "recording" | "preview" | "unavailable";
export type RecorderStatus = { state: Exclude<RecorderState, "recording"> };
export type RecordingClaim = { id: number; held: boolean; shortcut: boolean };
export type RecorderSettings = { pointing: boolean; shortcut: boolean; timeout: number; binding?: VoiceBinding; global?: boolean };
export type SidepanelVoiceRequest = { action: "settings" | "disconnect" } |
  { action: "claim"; id: number; held: boolean } | { action: "end"; id: number } |
  { action: "cursor" | "frame"; id: number; previous?: Region; locator?: Region };
export type SidepanelVoiceEvent = { connectionId: string; command: RecorderCommand } | { settings: RecorderSettings };
export type RecorderCommand = { action: "start" } | { action: "stop"; id: number } |
  { action: "release"; id: number; first: boolean };
export const regionSize = 640;
export const tileSize = 320;
export type Point = { x: number; y: number };
export type Cursor = Point & { displayId: number };
export type Region = Point & { displayId: number; width: number; height: number };
export type PointingFrame = {
  cursor: Cursor;
  region: Region;
  crop: Uint8Array<ArrayBuffer>;
  overview?: Uint8Array<ArrayBuffer>;
};
export type PointingBridge = {
  settings?: RecorderSettings;
  publishSettings?(settings: RecorderSettings): void;
  updateFloat?(state: VoiceFloatState | null): void;
  onGlobalCommand?(listener: (command: VoiceGlobalCommand) => void): () => void;
  claimRecorder(claim: RecordingClaim): Promise<boolean>;
  releaseRecorder(id: number): void;
  cursor(): Promise<Cursor>;
  setRecorderStatus(status: RecorderStatus): void;
  onRecorderCommand(listener: (command: RecorderCommand) => void): () => void;
  frame(previous?: Region, locator?: Region): Promise<PointingFrame>;
};

// 全程使用桌面逻辑坐标。只移动越过内框的轴，抵达屏幕边缘后让指针继续移动。
export function followCursor(cursor: Cursor, bounds: { width: number; height: number }, previous?: Region): Region {
  const { width, height } = bounds;
  const { displayId } = cursor;
  const same = previous?.displayId === displayId && previous.width === width && previous.height === height;
  function origin(pointer: number, size: number, last?: number) {
    const center = pointer - regionSize / 2;
    const value = last === undefined ? center : Math.max(center - 160, Math.min(center + 160, last));
    return Math.max(0, Math.min(size - regionSize, value));
  }
  return {
    displayId, width, height,
    x: origin(cursor.x, width, same ? previous.x : undefined),
    y: origin(cursor.y, height, same ? previous.y : undefined),
  };
}
