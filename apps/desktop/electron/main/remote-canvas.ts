import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";
import { serializePluginReference, type PluginInsertReferencesInput, type PluginViewCaptureInput, type PluginViewCaptureResult } from "@pi-desktop/plugin-sdk";
import type { PluginReferenceAnswer, PluginReferenceOffer } from "@pi-desktop/shared";
import { BrowserCdp } from "./browser-cdp";
import { saveComposerPasteFiles } from "./composer-paste";
import type { PluginViewOpenRequest } from "./plugin-view-host";
import { viewEntryUrl } from "./plugin-view-location";
import { pluginViewContextGone } from "./plugin-view-scope";
import { RemoteBrowser } from "./remote-browser";
import { parseRemoteBrowserRequest } from "./remote-browser-request";

const canvasState = { url: "pi:canvas", title: "画布", isLoading: false, canGoBack: false, canGoForward: false };
type Size = { width: number; height: number };
type Options = PluginViewOpenRequest & {
  context: { scope: "session"; sessionId: string; projectPath: string | null };
  dataDir: string;
  check: () => void;
  invoke: (channel: string, payload: Record<string, unknown>) => Promise<unknown>;
};
type Page = {
  key: string;
  window: BrowserWindow;
  options: Options;
  cdp: BrowserCdp;
  ready: Promise<void>;
  idle?: NodeJS.Timeout;
  inProject?: boolean;
  pending?: { offer: PluginReferenceOffer; sent: boolean; finish: (inserted: number) => void };
};

function viewport(input: Record<string, unknown>): Size {
  const { width, height } = input;
  if (typeof width !== "number" || typeof height !== "number" || !Number.isSafeInteger(width) ||
      !Number.isSafeInteger(height) || width <= 0 || height <= 0) throw new Error("无效的画布尺寸");
  return { width, height };
}

// 画布依赖宿主回环代理和真实 iframe 来源。仅投射隔离的插件页，不把代理地址或登录态交给客户端。
export class RemoteCanvas {
  private readonly pages = new Map<string, Page>();
  private readonly casts = new RemoteBrowser<Page>(page => {
    page.pending?.finish(0);
    if (!this.pages.has(page.key)) return;
    // 切换标签或网络重连时短暂保留当前项目，但不继续传帧。
    page.idle = setTimeout(() => this.destroy(page), 30_000);
    page.idle.unref();
  });

  private readonly createWindow: (options: Options, size: Size) => BrowserWindow;

  constructor(createWindow: (options: Options, size: Size) => BrowserWindow) { this.createWindow = createWindow; }

  owns(streamId: string) { return this.casts.owns(streamId); }

  async start(streamId: string, input: Record<string, unknown>, options: Options) {
    const { clientId } = input;
    if (typeof clientId !== "string" || !clientId) throw new Error("缺少画布页面标识");
    const size = viewport(input);
    const key = JSON.stringify([options.context.sessionId, options.context.projectPath, clientId]);
    let page = this.pages.get(key);
    if (page) {
      this.casts.close(page);
      clearTimeout(page.idle);
      page.options = options;
      page.window.setContentSize(size.width, size.height);
    } else {
      page = this.create(key, options, size);
    }
    const current = page;
    await this.casts.start(streamId, current, size, async () => {
      await current.ready;
      current.options.check();
      return current.window.webContents;
    });
    return { tabId: "canvas", state: { ...canvasState, canvasDrag: current.inProject } };
  }

  private create(key: string, options: Options, size: Size) {
    const window = this.createWindow(options, size);
    const wc = window.webContents;
    const page: Page = { key, window, options, cdp: new BrowserCdp(), ready: Promise.resolve() };
    this.pages.set(key, page);
    window.once("closed", () => this.destroy(page));
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", event => event.preventDefault());
    wc.on("render-process-gone", () => this.destroy(page));
    wc.ipc.handle("pi-plugin-panel-invoke", (event, channel, payload) => {
      if (event.senderFrame !== wc.mainFrame || typeof channel !== "string") throw new Error("无效的画布请求");
      return this.invoke(page, channel, payload);
    });
    const url = new URL(viewEntryUrl(options.htmlPath, null, options.context));
    url.searchParams.set("piRemoteCanvas", "1");
    page.ready = wc.loadURL(url.href);
    void page.ready.catch(() => this.destroy(page));
    return page;
  }

  async control(streamId: string, input: Record<string, unknown>) {
    if (input.action === "stop") { this.casts.stop(streamId); return { ok: true }; }
    const { page, next } = this.casts.get(streamId);
    page.options.check();
    const wc = page.window.webContents;
    switch (input.action) {
      case "next": {
        const frame = await next();
        page.options.check();
        const pending = page.pending;
        const state = { ...canvasState, canvasDrag: page.inProject };
        if (!pending || pending.sent || pending.offer.expiresAt <= Date.now()) return { ...frame, state };
        pending.sent = true;
        return { ...frame, state: { ...state, canvasOffer: pending.offer } };
      }
      case "canvasResize": {
        const { width, height } = viewport(input);
        page.window.setContentSize(width, height);
        break;
      }
      case "canvasOpen":
        if (typeof input.location !== "string") throw new Error("无效的画布定位信息");
        wc.send("pi-plugin-panel-event:view:open", { path: input.location, requestId: input.requestId });
        break;
      case "canvasAnswer": {
        const answer = input.answer as PluginReferenceAnswer;
        const pending = page.pending;
        if (pending?.sent && pending.offer.requestId === answer?.requestId) {
          pending.finish("inserted" in answer && answer.inserted > 0 ? answer.inserted : 0);
        }
        break;
      }
      default: {
        const action = parseRemoteBrowserRequest(input);
        if (action.action !== "mouse" && action.action !== "key" && action.action !== "text") throw new Error("无效的画布操作");
        await page.cdp.send(wc, action.method, action.params);
      }
    }
    return { ok: true };
  }

  private async invoke(page: Page, channel: string, payload: Record<string, unknown>) {
    const { context: { sessionId }, invoke, check, dataDir, pluginId } = page.options;
    check();
    const input = { ...payload, sessionId, remoteCanvasId: page.window.webContents.id };
    if (channel === "view.capture") return this.capture(page, payload.rect as PluginViewCaptureInput["rect"]);
    if (channel === "composer.insertAttachments") {
      const shot = (payload.attachments as { data: string }[])[0];
      const files = await saveComposerPasteFiles(dataDir, sessionId, [{ name: "画布截图.png", mimeType: "image/png",
        data: Uint8Array.from(Buffer.from(shot.data, "base64")).buffer }]);
      return this.offer(page, files.map(file => ({ file })));
    }
    if (channel === "canvas.reference") {
      const refs = await invoke("canvas.resolveReferences", input) as PluginInsertReferencesInput["references"];
      return this.offer(page, refs.map(ref => ({ label: ref.label, send: serializePluginReference(pluginId, ref) })));
    }
    if (!channel.startsWith("canvas.")) throw new Error("不支持的画布请求");
    if (channel === "canvas.context") {
      page.inProject = !!(payload.context as { projectId?: string } | null)?.projectId;
    }
    if (channel === "canvas.disconnect" || channel === "canvas.connect") page.inProject = false;
    return invoke(channel, input);
  }

  // 只操作上报视口的页面。断开后不能误用本机或另一台远端的画布。
  private activePage(sessionId: string, remoteCanvasId: number) {
    for (const page of this.pages.values()) {
      if (page.options.context.sessionId === sessionId && page.window.webContents.id === remoteCanvasId && this.casts.has(page)) {
        page.options.check();
        return page;
      }
    }
    throw new Error("请在远控端重新打开当前会话的画布");
  }

  reveal(sessionId: string, id: number, location: string) {
    this.activePage(sessionId, id).window.webContents.send("pi-plugin-panel-event:view:open", { path: location });
  }

  async captureForTool(input: PluginViewCaptureInput, id: number) {
    return this.capture(this.activePage(input.sessionId, id), input.rect);
  }

  private async capture(page: Page, rect: PluginViewCaptureInput["rect"]): Promise<PluginViewCaptureResult> {
    page.options.check();
    if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) {
      throw new Error("无效的画布截图范围");
    }
    const wc = page.window.webContents;
    const zoom = wc.getZoomFactor();
    const image = await wc.capturePage({ x: Math.round(rect.x * zoom), y: Math.round(rect.y * zoom),
      width: Math.ceil(rect.width * zoom), height: Math.ceil(rect.height * zoom) }, { stayHidden: true });
    if (image.isEmpty() || !this.casts.has(page)) throw new Error("未截取到画布");
    const png = image.toPNG();
    return { mimeType: "image/png", data: png.toString("base64"), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
  }

  private offer(page: Page, references: PluginReferenceOffer["references"]) {
    const { pluginId, context: { sessionId } } = page.options;
    if (page.pending || !this.casts.has(page)) throw new Error("远端输入框不可用");
    const offer = { pluginId, sessionId, references, requestId: randomUUID(), expiresAt: Date.now() + 10_000 };
    return new Promise<{ inserted: number }>(resolve => {
      const finish = (inserted: number) => {
        clearTimeout(timer);
        page.pending = undefined;
        resolve({ inserted });
      };
      const timer = setTimeout(() => finish(0), 10_000);
      page.pending = { offer, sent: false, finish };
    });
  }

  private destroy(page: Page) {
    if (this.pages.get(page.key) !== page) return;
    this.pages.delete(page.key);
    clearTimeout(page.idle);
    this.casts.close(page);
    page.cdp.detach();
    if (!page.window.isDestroyed()) page.window.destroy();
  }

  closeContext(gone: { sessionId: string } | { projectPath: string }) {
    for (const page of this.pages.values()) if (pluginViewContextGone(page.options.context, gone)) this.destroy(page);
  }

  dispose() {
    for (const page of this.pages.values()) this.destroy(page);
  }
}
