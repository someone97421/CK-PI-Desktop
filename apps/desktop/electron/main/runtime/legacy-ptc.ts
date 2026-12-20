import type { ModeRunResult } from "@pi-desktop/shared";

export function hasSavedPtcMode({ run, ptcSnapshot }: ModeRunResult): boolean {
  if (ptcSnapshot !== undefined && (!ptcSnapshot || ptcSnapshot.id !== "ptc" ||
      ptcSnapshot.source !== "user" || !Array.isArray(ptcSnapshot.stages))) {
    throw Object.assign(new Error("Invalid saved PTC mode"), { errorCode: "MODE_SNAPSHOT_INVALID" });
  }
  return ptcSnapshot !== undefined || run?.modeId === "ptc";
}
