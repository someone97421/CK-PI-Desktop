import type { AppError, UiMessage } from "@pi-desktop/shared";

type ErrorModel = Pick<UiMessage, "providerId" | "modelId" | "responseModelId">;

export function chatErrorModel(error?: AppError, message: ErrorModel = {}): ErrorModel {
  if (error?.code !== "CONTEXT_COMPACTION_FAILED") return message;
  // 压缩可能由独立模型执行，旧错误缺少归属时不能套用对话模型。
  const details = error.details;
  if (!details || typeof details !== "object") return {};
  const providerId = "providerId" in details && details.providerId;
  const modelId = "modelId" in details && details.modelId;
  return typeof providerId === "string" && typeof modelId === "string" ? { providerId, modelId } : {};
}
