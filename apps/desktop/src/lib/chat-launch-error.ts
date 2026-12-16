import { OAUTH_AUTH_KIND, type UiMessage } from "@pi-desktop/shared";
import { sameComposerModelId } from "./composer-models";

type TranscriptMessage = {
  role: string;
  content?: string;
  attachments?: UiMessage["attachments"];
  thinking?: string;
  error?: unknown;
};

/** An assistant row that only carries a launch error is still the conversation. */
export function messageHasTranscriptContent(message: TranscriptMessage): boolean {
  const hasContent = Boolean((message.content || "").trim());
  const hasThinking =
    typeof message.thinking === "string" && Boolean(message.thinking.trim());
  if (message.role === "assistant") {
    return hasContent || hasThinking || Boolean(message.error);
  }
  // 纯语音等附件消息在本地回显时没有正文，不能继续显示欢迎页。
  return hasContent || message.role === "tool" ||
    (message.role === "user" && Boolean(message.attachments?.length));
}

type VendorSessionModel = {
  providerId?: string | null;
  modelId?: string | null;
};

type VendorModelProvider = {
  id: string;
  authKind?: string;
  models?: ReadonlyArray<{ id: string }>;
};

/**
 * Vendor accounts refuse a session model the account list did not return.
 * An empty list means the catalog has not loaded, not that the account
 * offers nothing, so it must not turn a normal empty chat into an error.
 */
export function vendorAccountOmitsSessionModel(
  session: VendorSessionModel | null | undefined,
  providers: readonly VendorModelProvider[],
): boolean {
  const providerId = session?.providerId?.trim();
  const modelId = session?.modelId?.trim();
  if (!providerId || !modelId) return false;
  const provider = providers.find((item) => item.id === providerId);
  if (!provider || provider.authKind !== OAUTH_AUTH_KIND) return false;
  const models = provider.models ?? [];
  if (models.length === 0) return false;
  return !models.some((model) => sameComposerModelId(model.id, modelId));
}
