import { app, BrowserWindow, globalShortcut, screen, type IpcMain } from "electron";
import { join } from "node:path";
import { getModuleDirectory } from "../module-path";
import type { HostProcess } from "../host-process";
import { defaultVoiceBinding, voiceControl, type VoiceBinding } from "../../shared/voice-shortcut";
import { VOICE_FLOAT, type RecorderSettings, type VoiceFloatAction, type VoiceFloatState, type VoiceGlobalCommand } from "../../shared/voice-pointing";

const width = 388, height = 96;
export type VoiceKeyEvent = { id: number; action: "down" | "up" | "send" | "cancel" };

export function registerGlobalVoice(ipc: IpcMain, main: () => BrowserWindow | null, host: () => HostProcess | null,
  report: (reason: unknown) => void) {
  let overlay: BrowserWindow | undefined;
  let state: VoiceFloatState | null = null;
  let ready = false;
  let dragging = false;
  let binding: VoiceBinding | undefined;
  let generation = 0;
  let listening = false;
  const controls = new Set<string>();
  let controlsActive = false;
  let pending = Promise.resolve();
  function send(command: VoiceGlobalCommand) {
    const win = main();
    if (win && !win.isDestroyed()) win.webContents.send(VOICE_FLOAT, command);
  }

  function sync() {
    const h = host();
    if (!h) return;
    const fallback = controlsActive && controls.size < 2;
    if (!binding && !fallback && !listening) return;
    listening = !!binding || fallback;
    const id = generation;
    const request = { id, binding, controls: fallback };
    pending = pending.then(async () => {
      if (id !== generation || h !== host()) return;
      const result = await h.call<{ supported: boolean }>("keyboard.watchVoiceShortcut", request);
      if (id === generation && h === host() && binding) send({ action: "support", supported: result.supported });
    }).catch(reason => {
      report(reason);
      if (id === generation && binding) send({ action: "support", supported: false });
    });
  }

  function configure(settings?: RecorderSettings) {
    const next = settings?.shortcut && settings.global ? settings.binding ?? defaultVoiceBinding : undefined;
    if (JSON.stringify(binding) === JSON.stringify(next)) return;
    binding = next;
    generation++;
    sync();
  }

  function key({ id, action }: VoiceKeyEvent) {
    if (id !== generation) return;
    if (action === "down" || action === "up") {
      if (binding) send({ action, background: !main()?.isFocused() });
    } else if (controlsActive && !controls.has(action === "send" ? "Return" : "Escape")) {
      if (voiceControl(binding) !== action) send({ action });
    }
  }

  function setControls(enabled: boolean) {
    if (controlsActive === enabled) return;
    controlsActive = enabled;
    // 仅可操作时占用确认键，发送中不能拦截其他应用的回车。
    if (enabled) {
      for (const [key, action] of [["Return", "send"], ["Escape", "cancel"]] as const) {
        if (globalShortcut.register(key, () => {
          if (controlsActive && voiceControl(binding) !== action) send({ action });
        })) controls.add(key);
      }
      if (controls.size < 2) sync();
    } else {
      for (const key of controls) globalShortcut.unregister(key);
      if (controls.size < 2) sync();
      controls.clear();
    }
  }

  function close() {
    const win = overlay;
    overlay = undefined;
    state = null;
    ready = dragging = false;
    setControls(false);
    if (win && !win.isDestroyed()) win.destroy();
  }

  function home() {
    const bounds = screen.getPrimaryDisplay().bounds;
    overlay?.setPosition(Math.round(bounds.x + (bounds.width - width) / 2), Math.round(bounds.y + bounds.height * .75 - height / 2));
  }

  function open() {
    const win = new BrowserWindow({
      width, height, frame: false, show: false, transparent: true, backgroundColor: "#00000000", hasShadow: false,
      focusable: false, skipTaskbar: true, alwaysOnTop: true, resizable: false, fullscreenable: false,
      ...(process.platform === "darwin" ? { type: "panel" as const, acceptFirstMouse: true } : {}),
      webPreferences: { preload: join(getModuleDirectory(import.meta.url), "../preload/index.cjs"),
        sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    overlay = win;
    win.setAlwaysOnTop(true, "screen-saver");
    if (process.platform === "darwin") win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    home();
    function lost(reason?: unknown) {
      if (win !== overlay) return;
      if (reason) report(reason);
      send({ action: "cancel" });
      close();
    }
    win.once("closed", () => lost());
    win.webContents.once("render-process-gone", (_, details) => lost(details));
    const dev = process.env.ELECTRON_RENDERER_URL;
    const loaded = dev ? win.loadURL(new URL("voice-float.html", dev).toString())
      : win.loadFile(join(getModuleDirectory(import.meta.url), "../renderer/voice-float.html"));
    void loaded.then(() => {
      if (win !== overlay) return;
      ready = true;
      win.webContents.send(VOICE_FLOAT, state);
      win.showInactive();
    }).catch(lost);
  }

  function actionFromOverlay(action: VoiceFloatAction) {
    const win = main();
    if (!win || !overlay) return;
    if (action === "drag-start") {
      dragging = true;
      if (process.platform === "darwin" && app.isHidden()) app.show();
      if (win.isMinimized()) win.restore();
      if (!win.isVisible()) win.showInactive();
      win.moveTop();
    }
    if (action === "drag-start" || action === "drag-move" || action === "drop" || action === "drag-cancel") {
      if (!dragging) return;
      const cursor = screen.getCursorScreenPoint();
      const bounds = win.getContentBounds();
      const zoom = win.webContents.getZoomFactor();
      const point = { x: (cursor.x - bounds.x) / zoom, y: (cursor.y - bounds.y) / zoom };
      if (action === "drop" || action === "drag-cancel") {
        dragging = false;
        home();
        if (action === "drop") win.focus();
      } else overlay.setPosition(cursor.x + 12, cursor.y - height / 2);
      send({ action, point });
    } else send({ action });
  }

  ipc.on(VOICE_FLOAT, (event, value: VoiceFloatState | null | VoiceFloatAction) => {
    if (event.senderFrame !== event.sender.mainFrame) return;
    if (typeof value === "string") {
      if (event.sender === overlay?.webContents) actionFromOverlay(value);
    } else if (event.sender === main()?.webContents) {
      if (!value) return close();
      state = value;
      setControls(value.phase !== "sending" && value.phase !== "error");
      if (!overlay) {
        try { open(); } catch (error) { report(error); send({ action: "cancel" }); close(); }
      } else if (ready) overlay.webContents.send(VOICE_FLOAT, state);
    }
  });
  function reset() { configure(); close(); }
  app.once("will-quit", reset);
  return { key, configure, sync, reset, get visible() { return !!overlay; } };
}
