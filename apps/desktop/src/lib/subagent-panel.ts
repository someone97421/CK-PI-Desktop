import type { UiMessage } from "@pi-desktop/shared";
import { toolResultPayload } from "./tool-presentation";
import { delegationExecutionKey } from "./tool-display";

/** 工作面板当前选中的子代理观测目标。 */
export type SubagentPanelSelection = {
  sessionId: string;
  /** 执行展示键；旧消息回退到 delegationId。 */
  delegationId: string;
  /** Connect an explicit search to the shared transcript reading view. */
  searchRequestId?: number;
};

/** The delegation id the Task result recorded, if the runtime returned one. */
export function recordedDelegationId(message: UiMessage): string | undefined {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const delegationId = delegationExecutionKey(payload);
  return typeof delegationId === "string" && delegationId ? delegationId : undefined;
}

/**
 * The stable delegation id a transcript row is keyed by: the Task result's
 * `delegationId` when the runtime recorded one, else the call's own identity.
 * Shared by the delegation topology and the subagent transcript tab.
 */
export function delegationIdForMessage(message: UiMessage): string {
  return recordedDelegationId(message) || message.toolCallId || message.id;
}
