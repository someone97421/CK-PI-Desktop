import type { BrowserWindow, IpcMain, WebContents } from "electron";
import {
  VOICE_RECORDER, type RecorderCommand, type RecorderSettings, type RecorderStatus, type RecordingClaim,
  type SidepanelVoiceEvent, type SidepanelVoiceRequest,
} from "../../shared/voice-pointing";
import type { HostProcess } from "../host-process";
import { acquireBackgroundLease } from "../live-voice/background-lease";
import { samplePointing } from "./voice-pointing";
import { registerGlobalVoice } from "./voice-global";

export function registerVoiceRecorder(
  ipc: IpcMain, main: () => BrowserWindow | null, host: () => HostProcess | null,
  report: (reason: unknown) => void, publish: (event: SidepanelVoiceEvent) => void,
) {
  const globalVoice = registerGlobalVoice(ipc, main, host, report);
  let desktop: WebContents | undefined;
  let status: RecorderStatus = { state: "unavailable" };
  let settings: RecorderSettings = { pointing: false, shortcut: false, timeout: 300 };
  let active: { connectionId?: string; id: number; watchId: number; release?: () => void } | undefined;
  let nextWatch = 0;
  let keyboard = Promise.resolve();

  function watch(id: number, held = false) {
    if (process.platform !== "win32" && process.platform !== "darwin") return;
    keyboard = keyboard.then(async () => {
      await host()?.call("keyboard.watchRightAlt", { id, held }, 1500);
    }).catch(report);
  }

  // 在打开麦克风前原子占用。各个 Renderer 的录音编号会重复，原生监听要独立编号。
  function claim({ id, held, shortcut }: RecordingClaim, connectionId?: string) {
    if (active) return false;
    const watchId = shortcut && (!settings.binding || settings.binding.code === "AltRight") ? ++nextWatch : 0;
    active = { connectionId, id, watchId, release: connectionId ? undefined : acquireBackgroundLease(main()) };
    if (watchId) watch(watchId, held);
    return true;
  }

  function end(connectionId?: string, id?: number) {
    if (!active || active.connectionId !== connectionId || (id !== undefined && active.id !== id)) return;
    if (active.watchId) watch(0);
    active.release?.();
    active = undefined;
  }

  function send(command: RecorderCommand) {
    if (active?.connectionId) publish({ connectionId: active.connectionId, command });
    else if (desktop && !desktop.isDestroyed()) desktop.send(VOICE_RECORDER, command);
  }

  function rightAltReleased(watchId: number, first: boolean) {
    if (watchId && active?.watchId === watchId) send({ action: "release", id: active.id, first });
  }

  function control(action: "state" | "start" | "stop") {
    if (active) {
      if (action === "stop") send({ action, id: active.id });
      return "recording" as const;
    }
    if (!desktop || desktop.isDestroyed() || desktop !== main()?.webContents) return "unavailable" as const;
    if (action === "start" && status.state === "idle") send({ action });
    return status.state;
  }

  function registerDesktop(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) {
    const sender = event.sender;
    const window = main();
    if (!window || sender !== window.webContents || event.senderFrame !== sender.mainFrame) return false;
    if (desktop !== sender) {
      end();
      desktop = sender;
      const reset = () => {
        if (desktop !== sender) return;
        status = { state: "unavailable" };
        globalVoice.reset();
        end();
      };
      sender.on("did-navigate", reset);
      sender.on("render-process-gone", reset);
      sender.once("destroyed", reset);
      // macOS 最小化会主动 hide；Windows 关闭到托盘只应停止桌面自己的录音。
      if (process.platform !== "darwin") window.on("hide", () => {
        if (desktop === sender && !active?.connectionId && !window.isMinimized() && !globalVoice.visible) control("stop");
      });
    }
    return true;
  }

  ipc.handle(VOICE_RECORDER, (event, input: RecordingClaim) => registerDesktop(event) && claim(input));
  ipc.on(VOICE_RECORDER, (event, input: RecorderStatus | { settings: RecorderSettings } | { end: number }) => {
    if (!registerDesktop(event)) return;
    if ("settings" in input) {
      settings = input.settings;
      globalVoice.configure(settings);
      publish({ settings });
    } else if ("end" in input) end(undefined, input.end);
    else status = input;
  });

  async function sidepanel(connectionId: string, request: SidepanelVoiceRequest) {
    switch (request.action) {
      case "settings": return settings;
      case "disconnect": return end(connectionId);
      case "end": return end(connectionId, request.id);
      case "claim": return claim({ id: request.id, held: request.held, shortcut: settings.shortcut }, connectionId);
      case "cursor":
      case "frame": {
        if (!settings.pointing || !active || active.connectionId !== connectionId || active.id !== request.id) {
          throw new Error("当前侧栏未开启指哪说哪录音");
        }
        const result = await samplePointing(request.action, request.previous, request.locator);
        if (!("crop" in result)) return result;
        return { ...result, crop: Buffer.from(result.crop).toString("base64"),
          overview: result.overview && Buffer.from(result.overview).toString("base64") };
      }
    }
  }

  return { control, sidepanel, rightAltReleased, globalVoice, disconnectPlugin() { if (active?.connectionId) end(active.connectionId); } };
}
