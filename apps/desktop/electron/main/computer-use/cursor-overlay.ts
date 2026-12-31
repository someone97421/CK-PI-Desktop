import { BrowserWindow, screen, systemPreferences } from "electron";
import { join } from "node:path";
import { IPC, type ComputerCursorEvent } from "@pi-desktop/shared";
import { getModuleDirectory } from "../module-path";
import { suppressLinuxFramelessSystemMenu } from "../frameless-system-menu";

export type ComputerCursorOverlay = {
  apply: (event: ComputerCursorEvent) => void;
  close: () => void;
};

type DrawEvent = Extract<ComputerCursorEvent, { x: number }>;
const CURSOR_SIZE = 80;

function cursorPath(from: Electron.Point, to: Electron.Point, area: Electron.Rectangle) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const distance = Math.hypot(dx, dy);
  if (
    distance < 4 || from.x < area.x || from.x >= area.x + area.width ||
    from.y < area.y || from.y >= area.y + area.height
  ) return;

  // 二次贝塞尔的控制点也留在目标屏幕内，避免沿屏幕边缘移动时绕到邻屏。
  const bend = Math.min(0.18, 96 / distance);
  const cx = Math.max(area.x, Math.min(area.x + area.width - 1, from.x + dx / 2 - dy * bend));
  const cy = Math.max(area.y, Math.min(area.y + area.height - 1, from.y + dy / 2 + dx * bend));
  const duration = Math.min(400, 120 + distance * 0.22);
  return (elapsed: number) => {
    if (elapsed >= duration) return;
    const t = elapsed / duration;
    const u = t * t * (3 - 2 * t);
    const v = 1 - u;
    return {
      x: Math.round(v * v * from.x + 2 * v * u * cx + u * u * to.x),
      y: Math.round(v * v * from.y + 2 * v * u * cy + u * u * to.y),
    };
  };
}

export function createComputerCursorOverlay(input: {
  log?: (message: string, data?: Record<string, unknown>) => void;
}): ComputerCursorOverlay {
  let window: BrowserWindow | null = null;
  let grantId: string | null = null;
  let ready = false;
  let pending: DrawEvent | undefined;
  let anchor: Electron.Point | undefined;
  let position: Electron.Point | undefined;
  let flight: { target: Electron.Point; arrival: DrawEvent; timer: ReturnType<typeof setInterval> } | undefined;

  function cancelFlight(): void {
    if (flight) clearInterval(flight.timer);
    flight = undefined;
  }

  function resetPosition(): void {
    cancelFlight();
    position = undefined;
    anchor = undefined;
    pending = undefined;
  }

  function close(): void {
    resetPosition();
    const current = window;
    window = null;
    grantId = null;
    ready = false;
    if (current && !current.isDestroyed()) current.destroy();
  }

  function paint(current: BrowserWindow, event: DrawEvent, dip: Electron.Point, area: Electron.Rectangle): void {
    position = dip;
    const left = Math.max(area.x, Math.min(dip.x - CURSOR_SIZE / 2, area.x + area.width - CURSOR_SIZE));
    const top = Math.max(area.y, Math.min(dip.y - CURSOR_SIZE / 2, area.y + area.height - CURSOR_SIZE));
    const overlayOrigin = { x: left, y: top };
    if (!anchor || anchor.x !== left || anchor.y !== top) {
      anchor = overlayOrigin;
      current.setPosition(left, top);
    }
    if (!current.isVisible()) current.showInactive();
    current.webContents.send(IPC.event.computerCursor, { ...event, ...dip, overlayOrigin });
  }

  function draw(current: BrowserWindow, event: DrawEvent): void {
    const point = { x: Math.round(event.x), y: Math.round(event.y) };
    const target = process.platform === "win32" ? screen.screenToDipPoint(point) : point;
    // 实际操作不会等待动画。同一落点的执行结果替换到达帧，不重启滑行。
    if (flight && flight.target.x === target.x && flight.target.y === target.y) {
      flight.arrival = event;
      return;
    }
    cancelFlight();
    const area = screen.getDisplayNearestPoint(target).bounds;
    if (systemPreferences.getAnimationSettings().prefersReducedMotion) return paint(current, event, target, area);
    const from = position ?? screen.getCursorScreenPoint();
    const path = cursorPath(from, target, area);
    if (!path) return paint(current, event, target, area);

    const move = { kind: "move", grantId: event.grantId, ...target } as const;
    paint(current, move, from, area);
    const start = performance.now();
    const timer = setInterval(() => {
      if (!flight || flight.timer !== timer) return;
      try {
        const next = path(performance.now() - start);
        if (!next) {
          const { arrival } = flight;
          cancelFlight();
          paint(current, arrival, target, area);
        } else if (next.x !== position?.x || next.y !== position.y) {
          paint(current, move, next, area);
        }
      } catch (error) {
        input.log?.("computer cursor animation failed", { data: String(error) });
        close();
      }
    }, 16);
    flight = { target, arrival: event, timer };
  }

  function open(): void {
    const directory = getModuleDirectory(import.meta.url);
    const created = new BrowserWindow({
      width: CURSOR_SIZE,
      height: CURSOR_SIZE,
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      alwaysOnTop: true,
      autoHideMenuBar: true,
      ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
      webPreferences: {
        preload: join(directory, "../preload/index.cjs"),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    window = created;
    suppressLinuxFramelessSystemMenu(created);
    created.setIgnoreMouseEvents(true);
    created.setAlwaysOnTop(true, "screen-saver");
    if (process.platform === "darwin") {
      created.on("moved", () => {
        if (created !== window || !anchor || !created.isVisible()) return;
        const bounds = created.getBounds();
        if (bounds.x === anchor.x && bounds.y === anchor.y) return;
        const { x, y } = anchor;
        anchor = undefined;
        created.setPosition(x, y);
      });
      created.setVisibleOnAllWorkspaces(true, {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      });
    }
    created.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    created.webContents.on("will-navigate", (event) => event.preventDefault());
    created.on("closed", () => {
      if (window === created) close();
    });
    const dev = process.env.ELECTRON_RENDERER_URL;
    const loading = dev
      ? created.loadURL(new URL("computer-cursor.html", dev).toString())
      : created.loadFile(join(directory, "../renderer/computer-cursor.html"));
    void loading.then(() => {
      if (window !== created || created.isDestroyed()) return;
      ready = true;
      if (pending) draw(created, pending);
      pending = undefined;
    }).catch((error) => {
      if (window !== created) return;
      input.log?.("computer cursor overlay failed to open", { data: String(error) });
      close();
    });
  }

  return {
    apply(event) {
      try {
        if (event.kind === "show") {
          if (grantId !== event.grantId) close();
          else resetPosition();
          grantId = event.grantId;
          if (!window) open();
          else {
            window.hide();
            if (ready) window.webContents.send(IPC.event.computerCursor, event);
          }
          return;
        }
        if (event.grantId !== grantId || !window) return;
        if (event.kind === "hide") close();
        else if (ready) draw(window, event);
        else pending = event;
      } catch (error) {
        input.log?.("computer cursor overlay command failed", { data: String(error) });
        close();
      }
    },
    close,
  };
}
