import type { AppSettings, SessionSummary, SessionThinkingLevel } from "@pi-desktop/shared";
import type { createSessionLaunchRuntime } from "./session-launch";

export type SessionModelResolver = (
  sessionId: string,
  session: Pick<SessionSummary, "providerId" | "modelId" | "thinkingLevel" | "fastMode">,
  settings: AppSettings,
  overrides?: { providerId?: string; modelId?: string; thinkingLevel?: SessionThinkingLevel },
) => ReturnType<ReturnType<typeof createSessionLaunchRuntime>["resolveSessionModel"]>;
