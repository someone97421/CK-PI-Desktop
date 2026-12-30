import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  APP_NAME,
  APP_VERSION,
  ErrorCodes,
  IPC,
  PROTOCOL_VERSION,
  type ActivationScope,
  type HostStatusEvent,
} from "@pi-desktop/shared";
import { isGlibcUnsupportedError, GLIBC_UNSUPPORTED_STATUS } from "../linux-glibc";
import {
  DB_SCHEMA_TOO_NEW_STATUS,
  DatabaseStartupError,
  detectRuntimeArch,
  schemaTooNewOf,
} from "../host-boot-diagnostics";
import type { Logger } from "../logger";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import { syncPluginDisplayLocale } from "../plugin-display-locale";
import { RuntimeSupervisor } from "@pi-desktop/host-runtime";

type RestartKind = "host" | "sidecar";
export type RuntimeLifecycleDependencies = {
  runtimeState: RuntimeState;
  dataDir: string;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  startHost: () => Promise<void>;
  startSidecar: () => Promise<void>;
  drainApprovedPlanExecutions: () => Promise<void>;
  applyNetworkProxyFromAppSettings: (settings: unknown) => Promise<unknown>;
  plugins: PluginRuntime;
  setCurrentWorkspacePath: (path: string | null, projectKey?: string) => void;
  rememberPluginScopes: (
    list: Array<{ id?: string; scope?: ActivationScope }>,
  ) => void;
  refreshUserMcp: () => Promise<unknown>;
  isQuitting: () => boolean;
  /**
   * App language the plugin rows resolve their labels in. The host holds it,
   * and a fresh host process starts in English, so it is pushed again whenever
   * a host is (re)started.
   */
  getDisplayLocale: () => string;
};

export function createRuntimeLifecycle({
  runtimeState,
  dataDir,
  logger,
  sendToRenderer,
  startHost,
  startSidecar,
  drainApprovedPlanExecutions,
  applyNetworkProxyFromAppSettings,
  plugins,
  setCurrentWorkspacePath,
  rememberPluginScopes,
  refreshUserMcp,
  isQuitting,
  getDisplayLocale,
}: RuntimeLifecycleDependencies): {
  superviseRestart: (kind: RestartKind) => Promise<void>;
  ensurePromptRuntime: (sessionId?: string) => Promise<void>;
  observePower: (monitor: typeof import("electron").powerMonitor) => void;
  bootHostStatus: (bootError: unknown) => HostStatusEvent;
  runtimeArch: () => ReturnType<typeof detectRuntimeArch>;
  bootBackends: () => Promise<void>;
} {
  let runtimeArchCache: ReturnType<typeof detectRuntimeArch> | null = null;
  let started = false;
  const restarting = new Set<RestartKind>();
  const unrecoverable = new Set<RestartKind>();
  const available = (kind: RestartKind) => kind === "host"
    ? runtimeState.host?.isAvailable() === true
    : runtimeState.sidecar?.isClosed() === false;

  /**
   * Fatal boot refusals a restart can never fix (D380): the schema check comes
   * first because its stderr line is the more specific one.
   */
  const fatalStatusFor = (kind: RestartKind, error: unknown): HostStatusEvent | null => {
    const schema = schemaTooNewOf(error);
    if (schema) {
      logger.app("runtime", "error", "local data schema is newer than this build", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: schema,
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: DB_SCHEMA_TOO_NEW_STATUS,
        schema,
      };
    }
    if (error instanceof DatabaseStartupError) {
      logger.app("runtime", "error", "database startup failed", { data: error.status });
      return { ok: false, component: kind, fatal: true, message: error.status };
    }
    if (isGlibcUnsupportedError(error)) {
      logger.app("runtime", "error", "linux glibc is below the packaged host floor", {
        code: ErrorCodes.HOST_UNAVAILABLE,
        data: String(error),
      });
      return {
        ok: false,
        component: kind,
        fatal: true,
        message: GLIBC_UNSUPPORTED_STATUS,
      };
    }
    return null;
  };

  // The restart policy itself (backoff, window budget, single flight) is the
  // shared supervisor; everything renderer- or plugin-facing stays here.
  const supervisor = new RuntimeSupervisor({
    start: {
      host: async () => {
        await startHost();
        const sidecar = runtimeState.sidecar;
        const host = runtimeState.host;
        if (sidecar && host) sidecar.setHost(host);
        // A fresh host process starts in English, so the app language and
        // the language-dependent rows it draws have to be restored here:
        // nothing else re-applies settings after a crash.
        await syncPluginDisplayLocale(host, getDisplayLocale());
      },
      sidecar: startSidecar,
    },
    afterRestart: async (kind) => {
      const child = runtimeState[kind];
      // 恢复队列失败不能让监督器再启动一个仍然存活的进程。
      if (available(kind)) {
        await drainApprovedPlanExecutions().catch((error) => {
          logger.app("runtime", "warn", "queued plan recovery failed", { data: String(error) });
        });
      }
      // 恢复期间的第二次退出会合并进同一个重启请求，必须由本次循环继续重试。
      if (runtimeState[kind] !== child || !available(kind)) {
        throw new Error(`${kind} exited during restart`);
      }
    },
    isUnrecoverable: (error) => Boolean(schemaTooNewOf(error)) || isGlibcUnsupportedError(error)
      || error instanceof DatabaseStartupError,
    isShuttingDown: isQuitting,
    onEvent: (event) => {
      const { kind } = event;
      switch (event.phase) {
        case "fatal": {
          restarting.delete(kind);
          if (event.reason === "unrecoverable") {
            unrecoverable.add(kind);
            const status = fatalStatusFor(kind, event.error);
            if (status) sendToRenderer(IPC.event.hostStatus, status);
            return;
          }
          logger.app(
            "runtime",
            "error",
            kind + " restart limit reached; giving up",
            { code: ErrorCodes.HOST_UNAVAILABLE },
          );
          sendToRenderer(IPC.event.hostStatus, {
            ok: false,
            component: kind,
            fatal: true,
          });
          return;
        }
        case "restarted": {
          restarting.delete(kind);
          logger.app("runtime", "warn", kind + " restarted after crash");
          if (isQuitting() || restarting.size || !available("host") || !available("sidecar")) return;
          sendToRenderer(IPC.event.hostStatus, {
            ok: true,
            component: kind,
            restarted: true,
          });
          // The plugin rows were drawn from the dead process: re-read them so a
          // restart is invisible in the Extensions page and the launcher.
          sendToRenderer(IPC.event.pluginChanged, { reason: "hostRestart" });
          return;
        }
        case "restart_failed":
          logger.app("runtime", "error", kind + " restart failed", {
            data: String(event.error),
          });
          return;
        case "restarting":
          restarting.add(kind);
          logger.app("runtime", "info", `${kind} restarting`, { data: { attempt: event.attempt, delayMs: event.delayMs } });
          return;
      }
    },
  });

  const superviseRestart = (kind: RestartKind): Promise<void> =>
    supervisor.superviseRestart(kind);

  const ensurePromptRuntime = async (sessionId?: string): Promise<void> => {
    const required: RestartKind[] = sessionId?.startsWith("native-pi:") ? ["sidecar"] : ["host", "sidecar"];
    // 不与冷启动抢进程，也不绕过数据版本等不可恢复的启动错误。
    for (const kind of required) {
      if (!started || isQuitting() || unrecoverable.has(kind)) break;
      if (!runtimeState[kind] || restarting.has(kind)) await superviseRestart(kind);
      if (!available(kind)) break;
    }
    const missing = required.find((kind) => restarting.has(kind) || !available(kind));
    if (!started || isQuitting() || missing) {
      const hostDown = missing === "host";
      throw Object.assign(new Error(hostDown ? "host unavailable" : "sidecar unavailable"), {
        errorCode: hostDown ? ErrorCodes.HOST_UNAVAILABLE : ErrorCodes.AGENT_UNAVAILABLE,
      });
    }
  };

  let checking: Promise<void> | undefined;
  const checkAfterWake = async () => {
    await ensurePromptRuntime();
    const { host, sidecar } = runtimeState;
    if (!host || !sidecar || isQuitting()) return;
    // 唤醒时短暂繁忙不代表进程死亡。探测仅做诊断，真实退出由 onExit 接管。
    const [hostHealth, sidecarHealth] = await Promise.allSettled([
      host.call("app.health", {}, 5_000),
      sidecar.call("sidecar.health", {}, 5_000),
    ]);
    if (host !== runtimeState.host || sidecar !== runtimeState.sidecar || isQuitting()) return;
    const healthy = hostHealth.status === "fulfilled" && sidecarHealth.status === "fulfilled";
    logger.app("runtime", healthy ? "info" : "warn", "wake health check", {
      data: { host: hostHealth.status, sidecar: sidecarHealth.status },
    });
  };
  const observePower = (monitor: typeof import("electron").powerMonitor) => {
    const onPower = (event: "suspend" | "resume" | "lock-screen" | "unlock-screen") => {
      if (!started || isQuitting()) return;
      logger.app("runtime", "info", `power ${event}`, {
        data: { host: available("host"), sidecar: available("sidecar") },
      });
      if (checking || event === "suspend" || event === "lock-screen") return;
      checking = checkAfterWake().catch((error) => {
        logger.app("runtime", "warn", "wake recovery failed", { data: String(error) });
      }).finally(() => { checking = undefined; });
    };
    monitor.on("suspend", () => onPower("suspend"));
    monitor.on("resume", () => onPower("resume"));
    monitor.on("lock-screen", () => onPower("lock-screen"));
    monitor.on("unlock-screen", () => onPower("unlock-screen"));
  };

  /**
   * Boot outcome pushed once the renderer has mounted. Known unrecoverable
   * failures travel as status tokens the UI can phrase; anything else is the
   * raw error. The architecture check rides along even on success so an Intel
   * build under Rosetta gets a hint instead of silently running slower.
   */
  const bootHostStatus = (bootError: unknown): HostStatusEvent => {
    const status: HostStatusEvent = { ok: !bootError };
    if (bootError) {
      status.component = "host";
      status.fatal = true;
      const schema = schemaTooNewOf(bootError);
      if (schema) {
        status.message = DB_SCHEMA_TOO_NEW_STATUS;
        status.schema = schema;
      } else if (bootError instanceof DatabaseStartupError) {
        status.message = bootError.status;
      } else if (isGlibcUnsupportedError(bootError)) {
        status.message = GLIBC_UNSUPPORTED_STATUS;
      } else {
        status.message = String(bootError);
      }
    }
    const arch = runtimeArch();
    if (arch.mismatch) {
      status.archMismatch = {
        platform: arch.platform,
        processArch: arch.processArch,
        machineArch: arch.machineArch,
      };
    }
    return status;
  };

  const runtimeArch = (): ReturnType<typeof detectRuntimeArch> => {
    if (!runtimeArchCache) {
      runtimeArchCache = detectRuntimeArch();
      if (runtimeArchCache.mismatch) {
        logger.app("lifecycle", "warn", "build is not native to this cpu", {
          data: runtimeArchCache,
        });
      }
    }
    return runtimeArchCache;
  };

  const bootBackends = async (): Promise<void> => {
    mkdirSync(join(dataDir, "logs"), { recursive: true });
    logger.app("lifecycle", "info", "app boot " + APP_NAME + " " + APP_VERSION, {
      data: { protocolVersion: PROTOCOL_VERSION },
    });
    try {
      await startHost();
    } catch (error) {
      if (isQuitting() || !(error instanceof Error) ||
          error.message !== "host RPC timeout: app.handshake") throw error;
      // startHost disposes the timed-out child before rejecting.
      logger.app("runtime", "warn", "retrying host startup after handshake timeout");
      await startHost();
    }
    // Plugin rows are resolved in the host, so the app language is pushed once
    // the process answers. The startup sequence re-applies it with the stored
    // settings; this keeps a host that boots without that write honest.
    await syncPluginDisplayLocale(runtimeState.host, getDisplayLocale());
    try {
      const stored = await runtimeState.host!.call("settings.get");
      await applyNetworkProxyFromAppSettings(stored);
    } catch {
      await applyNetworkProxyFromAppSettings({ mode: "system" });
    }
    await startSidecar();
    started = true;

    // Keep plugin host services wired to live workspace / app metadata.
    plugins.setServices({
      getWorkspacePath: () => {
        try {
          // Best-effort sync cache; refreshed on demand by callers that await host.
          return (globalThis as any).__piWorkspacePath ?? null;
        } catch {
          return null;
        }
      },
      getAppVersion: () => APP_VERSION,
    });
    try {
      const workspace = await runtimeState.host!.call<{
        workspace: { path: string; projectKey?: string } | null;
      }>("workspace.get");
      setCurrentWorkspacePath(workspace.workspace?.path ?? null, workspace.workspace?.projectKey);
    } catch {
      setCurrentWorkspacePath(null);
    }

    // Restore enabled plugins.
    try {
      const listed = await runtimeState.host!.call<{ plugins: any[] }>("plugins.list");
      rememberPluginScopes(listed.plugins ?? []);
      for (const plugin of listed.plugins ?? []) {
        if (plugin.enabled && plugin.path) {
          try {
            await plugins.loadFromPath(plugin.path, plugin.permissions ?? [], {
              development: plugin.source === "dev",
            });
            // Dev plugins keep hot reload across restarts: the folder was picked
            // once, and the edit loop should not have to pick it again.
            if (plugin.source === "dev") plugins.watchDevPlugin(plugin.id);
            logger.app("plugin", "info", "plugin restored", {
              pluginId: plugin.id,
            });
          } catch (error) {
            logger.app("plugin", "error", "plugin restore failed", {
              pluginId: plugin.id,
              data: String(error),
            });
          }
        }
      }
      // Renderer-side plugin surfaces — the Extensions page and every plugin
      // `renderer` module — re-read the plugin list only when this event
      // arrives, and the window has already fetched the list by now. Without it
      // a restored plugin keeps no renderer UI until something else changes.
      sendToRenderer(IPC.event.pluginChanged, { reason: "restore" });
    } catch (error) {
      logger.app("plugin", "error", "plugin list failed", {
        data: String(error),
      });
    }

    // The user's MCP servers are only registered here; each one connects the
    // first time a session that can see it is assembled.
    await refreshUserMcp();
    await drainApprovedPlanExecutions().catch((error) =>
      logger.app("runtime", "warn", "queued approved plan drain failed", {
        data: String(error),
      }),
    );
  };

  return { superviseRestart, ensurePromptRuntime, observePower, bootHostStatus, runtimeArch, bootBackends };
}
