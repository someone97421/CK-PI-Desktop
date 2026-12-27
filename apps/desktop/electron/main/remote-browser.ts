import type { WebContents } from "electron";
import type { BrowserCdp } from "./browser-cdp";
import type { BrowserPane } from "./browser-view";

type Frame = { data: string; width: number; height: number };
type Page = { pane?: Pick<BrowserPane, "retainRendering">; cdp: BrowserCdp };
type Lease = {
  cursor: number;
  timer: NodeJS.Timeout;
  wake?: () => void;
};

const LEASE_MS = 30_000;

/** 每个真实页面只有一份最新帧；每条连接独立消费，不让慢客户端阻塞 Chromium。 */
class Cast {
  readonly leases = new Map<string, Lease>();
  ready?: Promise<void>;
  frame?: Frame;
  sequence = 0;
  private cleanup?: () => void;

  private publish(frame: Frame): void {
    this.frame = frame;
    this.sequence++;
    for (const lease of this.leases.values()) lease.wake?.();
  }

  async start(page: Page, wc: WebContents, width: number, height: number, end: () => void): Promise<void> {
    await page.cdp.attach(wc);
    if (!this.leases.size) return;
    const release = page.pane?.retainRendering(wc);
    const debug = wc.debugger;
    const message = (_event: unknown, method: string, params: Record<string, unknown>) => {
      if (method !== "Page.screencastFrame") return;
      const { sessionId, data, metadata } = params;
      void debug.sendCommand("Page.screencastFrameAck", { sessionId }).catch(end);
      if (typeof data !== "string" || !data || !metadata) return;
      const { deviceWidth, deviceHeight, pageScaleFactor } = metadata as Record<string, number>;
      // CDP 元数据为 DIP，JPEG 的像素尺寸受编码缩放和屏幕像素比影响，不能用于点击。
      const scale = wc.getZoomFactor() * (pageScaleFactor || 1);
      if (deviceWidth > 0 && deviceHeight > 0) {
        this.publish({ data, width: deviceWidth / scale, height: deviceHeight / scale });
      }
    };
    debug.on("message", message);
    debug.once("detach", end);
    wc.once("destroyed", end);
    this.cleanup = () => {
      debug.off("message", message);
      debug.off("detach", end);
      wc.off("destroyed", end);
      if (page.cdp.isAttached(wc)) {
        void debug.sendCommand("Page.stopScreencast").catch((error) => {
          if (page.cdp.isAttached(wc)) console.warn("浏览器停止投屏失败", error);
        });
      }
      release?.();
    };
    await debug.sendCommand("Page.startScreencast", {
      // 独立画布窗口随远端同步调整尺寸，不能用首次连接的窄屏尺寸限制后续帧。
      format: "jpeg", quality: 70, ...(page.pane ? { maxWidth: width, maxHeight: height } : {}),
    });
    if (!this.leases.size || this.frame) return;
    // 静态页面不一定重绘；补一张首屏，不能覆盖先到达的实时帧。
    try {
      const [metrics, shot] = await Promise.all([
        debug.sendCommand("Page.getLayoutMetrics"),
        debug.sendCommand("Page.captureScreenshot", { format: "jpeg", quality: 70 }),
      ]);
      if (!this.leases.size || this.frame) return;
      const { clientWidth, clientHeight } = metrics.cssVisualViewport;
      if (!shot.data || !(clientWidth > 0 && clientHeight > 0)) throw new Error("浏览器首帧不可用");
      this.publish({ data: shot.data, width: clientWidth, height: clientHeight });
    } catch (error) {
      if (!this.frame) throw error;
    }
  }

  async next(lease: Lease): Promise<Frame | undefined> {
    if (lease.wake) throw new Error("浏览器已在等待下一帧");
    if (lease.cursor === this.sequence) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          delete lease.wake;
          resolve();
        };
        const timer = setTimeout(wake, 2_000);
        lease.wake = wake;
      });
    }
    if (lease.cursor === this.sequence) return;
    lease.cursor = this.sequence;
    return this.frame;
  }

  close(): void {
    this.cleanup?.();
    this.frame = undefined;
  }
}

export class RemoteBrowser<PageType extends Page> {
  private readonly streams = new Map<string, { page: PageType; cast: Cast; lease: Lease }>();
  private readonly casts = new Map<PageType, Cast>();

  private readonly onIdle?: (page: PageType) => void;

  constructor(onIdle?: (page: PageType) => void) { this.onIdle = onIdle; }

  owns(key: string): boolean { return this.streams.has(key); }

  has(page: PageType): boolean { return this.casts.has(page); }

  async start(key: string, page: PageType, size: { width: number; height: number }, prepare: () => Promise<WebContents>): Promise<void> {
    this.stop(key);
    const cast = this.casts.get(page) ?? new Cast();
    this.casts.set(page, cast);
    const lease = { cursor: 0, timer: setTimeout(() => this.stop(key), LEASE_MS) };
    lease.timer.unref();
    cast.leases.set(key, lease);
    this.streams.set(key, { page, cast, lease });
    const end = () => {
      if (this.casts.get(page) === cast) this.close(page);
    };
    cast.ready ??= prepare().then((wc) => {
      if (cast.leases.size) return cast.start(page, wc, size.width, size.height, end);
    }).catch((error) => { end(); throw error; });
    await cast.ready;
    if (cast.leases.get(key) !== lease) throw new Error("浏览器投屏已停止");
    lease.timer.refresh();
  }

  get(key: string) {
    const stream = this.streams.get(key);
    if (!stream?.cast.frame) throw new Error("浏览器投屏未连接");
    const { page, cast, lease } = stream;
    lease.timer.refresh();
    return { page, next: async () => {
      const frame = await cast.next(lease);
      if (cast.leases.get(key) !== lease) throw new Error("浏览器投屏已停止");
      return frame;
    } };
  }

  stop(key: string): void {
    const stream = this.streams.get(key);
    if (!stream) return;
    const { page, cast, lease } = stream;
    this.streams.delete(key);
    clearTimeout(lease.timer);
    lease.wake?.();
    cast.leases.delete(key);
    if (!cast.leases.size) {
      this.casts.delete(page);
      cast.close();
      this.onIdle?.(page);
    }
  }

  close(page: PageType): void {
    const cast = this.casts.get(page);
    if (cast) for (const key of cast.leases.keys()) this.stop(key);
  }
}
