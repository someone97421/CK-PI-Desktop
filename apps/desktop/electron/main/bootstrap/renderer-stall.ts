import { app, dialog, MessageChannelMain, type BrowserWindow } from "electron";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import { RENDERER_HEALTH_PORT } from "../../shared/renderer-health";
import type { Logger } from "../logger";
import { createRendererStallMonitor, PROBE_INTERVAL_MS } from "../renderer-stall-monitor";
import { getActiveChatWindow } from "./chat-windows";

/** A native escape hatch even if the page can no longer run its own controls. */
export function createRendererStallRecovery(
  logger: Pick<Logger, "app">,
  getLocale: () => string,
  getRunningSessionIds: () => Iterable<string>,
) {
  const requests = new WeakMap<BrowserWindow, () => void>();

  function install(window: BrowserWindow, isCurrent: () => boolean) {
    const contents = window.webContents;
    let detach: (() => void) | undefined;
    const stop = () => {
      detach?.();
      detach = undefined;
    };
    const failed = (stage: string) => logger.app("diagnostics", "warn", "renderer stall recovery failed", {
      event: "rendererStallFailed", data: { stage },
    });

    const start = (loaded: boolean) => {
      stop();
      const loadedPid = loaded ? contents.getOSProcessId() : undefined;
      const canRecover = () => isCurrent() && !contents.isCrashed() &&
        (loadedPid === undefined || (!contents.isLoadingMainFrame() && contents.getOSProcessId() === loadedPid));
      const foreground = () => window.isFocused() && window.isVisible() && !window.isMinimized() &&
        window.isEnabled() && !contents.isDevToolsOpened();
      const record = (reason: string, elapsedMs?: number, pid = contents.getOSProcessId()) => {
        let metrics: Electron.ProcessMetric[] = [];
        try {
          metrics = app.getAppMetrics();
        } catch {
          failed("metrics"); // Missing telemetry must not prevent recovery.
        }
        const renderer = metrics.find(entry => entry.pid === pid);
        const gpu = metrics.find(entry => entry.type === "GPU");
        logger.app("diagnostics", "warn", "renderer stall", {
          event: reason === "unresponsive" ? "rendererUnresponsive" : "rendererStall",
          data: {
            reason, elapsedMs, pid, runningTurns: Array.from(getRunningSessionIds()).length,
            rendererWorkingSetKB: renderer?.memory.workingSetSize,
            gpuPid: gpu?.pid, gpuWorkingSetKB: gpu?.memory.workingSetSize,
          },
        });
      };
      const channel = loaded ? new MessageChannelMain() : null;
      const monitor = createRendererStallMonitor({
        canRecover,
        isForeground: foreground,
        probe: id => channel?.port1.postMessage(id),
        confirm: async (reason, elapsedMs, signal) => {
          const pid = contents.getOSProcessId();
          record(reason, elapsedMs, pid);
          const catalog = catalogs[resolveLocale(getLocale())];
          const labels = catalog.rendererStall;
          const manual = reason === "tray";
          const { response } = await dialog.showMessageBox(window, {
            type: "warning", message: manual ? labels.confirm : labels.title, detail: labels.detail,
            buttons: [manual ? catalog.common.cancel : labels.wait, labels.recover],
            defaultId: 0, cancelId: 0, noLink: true, signal,
          });
          return response === 1 && !signal.aborted && isCurrent() && contents.getOSProcessId() === pid;
        },
        recover: () => {
          // A normal reload may wait forever on the hung renderer. The existing
          // render-process-gone handler alone reloads it in a fresh process.
          logger.app("diagnostics", "info", "renderer stall recovery requested", {
            event: "rendererStallRecovery", data: { pid: contents.getOSProcessId() },
          });
          contents.forcefullyCrashRenderer();
        },
        onError: failed,
      });
      const manual = () => {
        if (!canRecover()) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
        monitor.request();
      };
      requests.set(window, manual);
      const disposeMonitor = () => {
        requests.delete(window);
        monitor.dispose();
      };
      if (!channel) {
        detach = disposeMonitor;
        return;
      }
      const { port1, port2 } = channel;
      const tick = () => monitor.tick(Date.now());
      const timer = setInterval(tick, PROBE_INTERVAL_MS);
      const noteUnresponsive = () => {
        if (canRecover() && foreground()) record("unresponsive");
      };
      contents.on("unresponsive", noteUnresponsive);
      window.on("blur", monitor.blur);
      window.on("hide", monitor.blur);
      window.on("minimize", monitor.blur);
      detach = () => {
        disposeMonitor();
        clearInterval(timer);
        contents.off("unresponsive", noteUnresponsive);
        window.off("blur", monitor.blur);
        window.off("hide", monitor.blur);
        window.off("minimize", monitor.blur);
        port1.close();
      };
      port1.on("message", ({ data }) => monitor.reply(data));
      port1.start();
      try {
        contents.mainFrame.postMessage(RENDERER_HEALTH_PORT, null, [port2]);
      } catch {
        clearInterval(timer);
        port2.close();
        failed("connect"); // The manual tray action remains available.
      }
    };
    contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
      if (isMainFrame && !isSameDocument) start(false);
    });
    contents.on("did-finish-load", () => start(true));
    contents.on("render-process-gone", stop);
    contents.once("destroyed", stop);
    window.once("closed", stop);
  }

  return {
    install,
    trayItem: (label: string, restore: () => void) => ({
      id: "renderer-recovery", label, click: () => {
        const window = getActiveChatWindow();
        ((window && requests.get(window)) ?? restore)();
      },
    }),
  };
}
