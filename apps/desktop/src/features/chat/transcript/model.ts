import type { ThinkingLevel, UiMessage } from "@pi-desktop/shared";
import { THINKING_LEVELS } from "@pi-desktop/shared";
import type { SubagentRun } from "../../../lib/assistant-turns";
import { toolResultPayload } from "../../../lib/tool-presentation";

export function delegateAgentName(
  message: UiMessage,
  delegate?: SubagentRun,
): string {
  if (delegate?.agentName) return delegate.agentName;
  const args = message.toolArgs;
  if (args && typeof args === "object" && !Array.isArray(args)) {
    const requested = (args as { agent?: unknown }).agent;
    if (typeof requested === "string") return requested;
  }
  const payload = toolResultPayload(message);
  if (payload && typeof payload === "object" && typeof (payload as { agent?: unknown }).agent === "string") {
    return (payload as { agent: string }).agent;
  }
  return "";
}

/** Effective model resolved for this delegation, recorded by the Task result. */
export function delegateModelId(message: UiMessage): string {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "";
  }
  const modelId = (payload as { modelId?: unknown }).modelId;
  return typeof modelId === "string" ? modelId.trim() : "";
}

/** What this delegation is for: the short label the model wrote, else its brief. */
export function delegateDescription(message: UiMessage): string {
  const args = message.toolArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const { description, task } = args as { description?: unknown; task?: unknown };
  const text = typeof description === "string" && description.trim() ? description : task;
  return typeof text === "string" ? text.replace(/\s+/g, " ").trim() : "";
}

/** 只显示实际发送的档位；显式 off 不等于 omit。 */
export function delegateThinkingLevel(message: UiMessage): ThinkingLevel | undefined {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const value = (payload as { thinkingLevel?: unknown }).thinkingLevel;
  if (
    typeof value !== "string" ||
    !THINKING_LEVELS.includes(value as ThinkingLevel)
  ) {
    return undefined;
  }
  return value as ThinkingLevel;
}

export type GeneratedImageRef = { path: string; mimeType?: string; index: number };

/** 卡片和导出使用相同的成功结果，不把失败项或生成参数当作图片。 */
export function generatedImageResults(message: UiMessage) {
  const payload = toolResultPayload(message);
  const record = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : null;
  const results = record?.kind === "generated-images" && Array.isArray(record.results) ? record.results : [];
  const images: GeneratedImageRef[] = results.flatMap((raw, index) => {
    if (!raw || typeof raw !== "object") return [];
    const item = raw as Record<string, unknown>;
    return item.status === "succeeded" && typeof item.path === "string"
      ? [{ path: item.path, index, mimeType: typeof item.mimeType === "string" ? item.mimeType : undefined }]
      : [];
  });
  return { record, results, images };
}
