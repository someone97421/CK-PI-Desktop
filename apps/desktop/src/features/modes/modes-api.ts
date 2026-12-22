import {
  IPC,
  type ModeControlRequest,
  type ModeResolveRequest,
  type ModeRun,
  type ModesChangedEvent,
  type ModeUpdateRequest,
} from "@pi-desktop/shared";

export type ModeRunControlResult = { run: ModeRun | null; continue: boolean };

export type ModesApiError = Error & { code?: string; details?: unknown };

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const bridge = window.piDesktop;
  if (!bridge?.invoke) throw new Error("piDesktop preload bridge unavailable");
  const result = await bridge.invoke<T>(channel, ...args);
  if (!result.ok) {
    throw Object.assign(new Error(result.error.message), {
      code: result.error.code,
      details: result.error.details,
    }) as ModesApiError;
  }
  return result.data;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** A run payload must carry the identity and revision the UI acts on. */
export function parseModeRun(value: unknown): ModeRun | null {
  const run = record(value);
  if (
    !run ||
    typeof run.id !== "string" ||
    typeof run.sessionId !== "string" ||
    typeof run.modeId !== "string" ||
    typeof run.stageId !== "string" ||
    typeof run.state !== "string" ||
    typeof run.revision !== "number"
  ) {
    return null;
  }
  return run as unknown as ModeRun;
}

export function parseModesChangedEvent(value: unknown): ModesChangedEvent | null {
  const event = record(value);
  if (!event || typeof event.sessionId !== "string" || !event.sessionId) return null;
  if (event.run === null || event.run === undefined) return { sessionId: event.sessionId, run: null };
  const run = parseModeRun(event.run);
  return run ? { sessionId: event.sessionId, run } : null;
}

function runResult(value: { run?: unknown; continue?: unknown } | null | undefined): ModeRunControlResult {
  return { run: parseModeRun(value?.run), continue: value?.continue === true };
}

export const modesApi = {
  getRun: (sessionId: string) =>
    invoke<{ run?: unknown }>(IPC.invoke.modesRunGet, sessionId).then((result) => parseModeRun(result?.run)),
  controlRun: (request: ModeControlRequest) =>
    invoke<{ run?: unknown; continue?: unknown }>(IPC.invoke.modesRunControl, request).then(runResult),
  updateRun: (request: ModeUpdateRequest) =>
    invoke<{ run?: unknown; continue?: unknown }>(IPC.invoke.modesRunUpdate, request).then(runResult),
  resolveRun: (request: ModeResolveRequest) =>
    invoke<{ run?: unknown; continue?: unknown }>(IPC.invoke.modesRunResolve, request).then(runResult),
  onRunChanged: (listener: (event: ModesChangedEvent) => void): (() => void) => {
    const bridge = window.piDesktop;
    if (!bridge?.on) return () => undefined;
    return bridge.on(IPC.event.modesChanged, (payload) => {
      const event = parseModesChangedEvent(payload);
      if (event) listener(event);
    });
  },
};
