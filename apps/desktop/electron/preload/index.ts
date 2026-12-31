import { contextBridge, ipcRenderer, webFrame, webUtils } from "electron";
import { IPC, IPC_WHITELIST } from "@pi-desktop/shared/protocol";
// Narrow subpath, not the package barrel: the preload is a single bundled file
// for a sandboxed renderer, so it must not pull the whole shared surface in.
import { decodeStartupAnimationArgument } from "@pi-desktop/shared/startup-animation";
import { PLUGIN_REFERENCE_OFFER, PLUGIN_REFERENCE_RESULT } from "@pi-desktop/shared/plugin-reference";
import { attachRendererHealthPort, RENDERER_HEALTH_PORT } from "../shared/renderer-health";
import { onBrowserElement } from "./browser-element";
import { NATIVE_DROP_SELECTION } from "../shared/composer-file-transfer";
import { VOICE_FLOAT, VOICE_POINTING, VOICE_RECORDER, type PointingBridge, type RecorderCommand,
  type VoiceFloatAction, type VoiceFloatState, type VoiceGlobalCommand } from "../shared/voice-pointing";

import { CHAT_WINDOW_OWNER, OPEN_CHAT_WINDOW } from "../shared/chat-window";

let additionalWindow = process.argv.includes("--pi-additional-window");
ipcRenderer.on(CHAT_WINDOW_OWNER, () => { additionalWindow = false; });

const LOCALE_ARGUMENT_PREFIX = "--pi-desktop-locale=";

function readOsLocale(): string | undefined {
  return process.argv
    .find((argument) => argument.startsWith(LOCALE_ARGUMENT_PREFIX))
    ?.slice(LOCALE_ARGUMENT_PREFIX.length);
}

function assertChannel(channel: string) {
  if (!IPC_WHITELIST.has(channel) && channel !== PLUGIN_REFERENCE_OFFER && channel !== PLUGIN_REFERENCE_RESULT) {
    throw new Error(`IPC channel not allowed: ${channel}`);
  }
}

const api = {
  isAdditionalChatWindow: () => additionalWindow,
  openChatWindow: (sessionId?: string, detached?: boolean) =>
    ipcRenderer.invoke(OPEN_CHAT_WINDOW, sessionId, detached),
  onBrowserElement,
  voicePointing: {
    cursor: () => ipcRenderer.invoke(VOICE_POINTING, "cursor"),
    claimRecorder: input => ipcRenderer.invoke(VOICE_RECORDER, input),
    releaseRecorder: id => ipcRenderer.send(VOICE_RECORDER, { end: id }),
    publishSettings: settings => ipcRenderer.send(VOICE_RECORDER, { settings }),
    updateFloat: state => ipcRenderer.send(VOICE_FLOAT, state),
    onGlobalCommand: listener => {
      const receive = (_: Electron.IpcRendererEvent, command: VoiceGlobalCommand) => listener(command);
      ipcRenderer.on(VOICE_FLOAT, receive);
      return () => { ipcRenderer.removeListener(VOICE_FLOAT, receive); };
    },
    setRecorderStatus: status => ipcRenderer.send(VOICE_RECORDER, status),
    onRecorderCommand: listener => {
      const receive = (_: Electron.IpcRendererEvent, command: RecorderCommand) => listener(command);
      ipcRenderer.on(VOICE_RECORDER, receive);
      return () => { ipcRenderer.removeListener(VOICE_RECORDER, receive); };
    },
    frame: (previous, locator) => ipcRenderer.invoke(VOICE_POINTING, "frame", previous, locator),
  } satisfies PointingBridge,
  invoke: async <T = unknown>(channel: string, ...args: unknown[]): Promise<T> => {
    assertChannel(channel);
    if (channel === IPC.invoke.composerPickFiles && Array.isArray(args[0])) {
      const paths = args[0].map((file: File) => webUtils.getPathForFile(file));
      return ipcRenderer.invoke(NATIVE_DROP_SELECTION, paths) as Promise<T>;
    }
    return ipcRenderer.invoke(channel, ...args) as Promise<T>;
  },
  on: (channel: string, listener: (...args: unknown[]) => void) => {
    assertChannel(channel);
    const wrapped = (_event: Electron.IpcRendererEvent, ...args: unknown[]) =>
      listener(...args);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  },
  onLiveVoicePort: () => {
    const listener = (event: Electron.IpcRendererEvent, payload: unknown) => {
      const value = payload && typeof payload === "object" ? payload as { callId?: unknown; nonce?: unknown } : null;
      const port = event.ports[0];
      if (!port || typeof value?.callId !== "string" || typeof value.nonce !== "string") return;
      window.postMessage({ kind: "pi-desktop-live-voice-port", callId: value.callId, nonce: value.nonce }, "*", [port]);
    };
    ipcRenderer.on(IPC.event.liveVoicePort, listener);
    return () => ipcRenderer.removeListener(IPC.event.liveVoicePort, listener);
  },
  channels: IPC,
  // Synchronous platform info so the renderer can style window chrome
  // (traffic lights on macOS vs. controls overlay on Windows/Linux)
  // before first paint, without an IPC round-trip.
  platform: process.platform,
  // `app.getLocale()` is resolved in the main process and passed as a renderer
  // creation argument. This keeps the locale available before first paint
  // without importing Electron's main-only `app` module in the sandbox.
  locale: readOsLocale(),
  // The boot animation must be on screen in the renderer's first frame, so it
  // arrives the same way the locale does: resolved in main, passed as a
  // creation argument, read synchronously here (D679). Null — no file, the
  // setting off, a later window of the same process — means the brand splash.
  startupAnimation: decodeStartupAnimationArgument(process.argv),
  /** Resolve a real dropped File without exposing Node or Electron to the page. */
  getDroppedFilePath: (file: File): string | null => {
    try {
      return webUtils.getPathForFile(file) || null;
    } catch {
      return null;
    }
  },
};

ipcRenderer.on(RENDERER_HEALTH_PORT, ({ ports }) => {
  if (ports.length === 1) attachRendererHealthPort(ports[0], window);
});

if (process.platform === "darwin") {
  // 页面缩放不改变原生红绿灯的尺寸，图钉和标题栏留白也要按原生尺寸布局。
  const syncNativeScale = () => {
    document.documentElement.style.setProperty("--ds-native-scale", String(1 / webFrame.getZoomFactor()));
  };
  window.addEventListener("DOMContentLoaded", syncNativeScale, { once: true });
  window.addEventListener("resize", syncNativeScale);
}

if (location.pathname.endsWith("/voice-float.html")) {
  contextBridge.exposeInMainWorld("voiceFloat", {
    action: (action: VoiceFloatAction) => ipcRenderer.send(VOICE_FLOAT, action),
    onState: (listener: (state: VoiceFloatState) => void) => {
      ipcRenderer.on(VOICE_FLOAT, (_, state) => listener(state));
    },
  });
} else contextBridge.exposeInMainWorld("piDesktop", api);

export type PiDesktopPreloadApi = typeof api;
