import type { ModeRunResult } from "@pi-desktop/shared";

export function hasSavedPtcMode({ run, ptcSnapshot }: ModeRunResult): boolean {
  if (ptcSnapshot !== undefined && (!ptcSnapshot || ptcSnapshot.id !== "ptc" ||
      ptcSnapshot.source !== "user" || !Array.isArray(ptcSnapshot.stages))) {
    throw Object.assign(new Error("Invalid saved PTC mode"), { errorCode: "MODE_SNAPSHOT_INVALID" });
  }
  return ptcSnapshot !== undefined || run?.modeId === "ptc";
}

/** 已有会话只读取持久化快照，不再加载用户目录下的模式包。 */
export async function legacyPtcResources(
  host: { call<T>(method: string, params?: unknown): Promise<T> }, mode: string, sessionId: string,
): Promise<ModeRunResult | undefined> {
  if (mode !== "ptc") return undefined;
  const state = await host.call<ModeRunResult>("modes.get", { sessionId, includePtcSnapshot: true });
  return hasSavedPtcMode(state) ? state : undefined;
}
