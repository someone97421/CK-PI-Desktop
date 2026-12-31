import {
  effectiveRemotePermissionMode,
  remotePermissionCeiling,
  type RacpPermissionMode,
  type RacpPolicy,
} from "@pi-desktop/shared";
import type { Principal, QueuedTurnRecord } from "./ports.js";
import type { TurnRecord } from "./turn-state.js";

export function canSteerPromotedTurn(
  active: TurnRecord,
  sessionMode: RacpPermissionMode,
  record: QueuedTurnRecord,
  principal: Pick<Principal, "subject" | "pairedDevice">,
): boolean {
  const externalDesktopTurn = active.principalSubject === undefined && active.runtimeTurnId === undefined;
  if (!principal.pairedDevice || record.principalSubject !== principal.subject) return false;
  if (!externalDesktopTurn && active.principalSubject !== principal.subject) return false;
  const activePermissionMode = externalDesktopTurn ? sessionMode : active.effectivePermissionMode;
  return activePermissionMode === record.effectivePermissionMode && active.permissionCeiling === record.permissionCeiling;
}

/** In-process admission marker set by the authenticated LAN WebUI edge. */
export const TRUSTED_LAN_WEBUI_TURN: unique symbol = Symbol("pi-desktop.lanWebUiTurn");

export function turnPermissionPolicy(
  sessionMode: RacpPermissionMode,
  policy: RacpPolicy,
  principal: Principal,
  lanWebUi: boolean,
) {
  // The maximum ceiling leaves the live Desktop policy in charge of tools
  // while keeping the durable safeguards of a ceiling-bound turn.
  if (lanWebUi) return { effectivePermissionMode: sessionMode, permissionCeiling: "auto" as const };

  const input = {
    policy,
    pairedDevice: principal.pairedDevice ?? false,
    approverOverride: principal.approverOverride ?? false,
  };
  return {
    effectivePermissionMode: effectiveRemotePermissionMode({ ...input, sessionMode }),
    permissionCeiling: remotePermissionCeiling(input),
  };
}
