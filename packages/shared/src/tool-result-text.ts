export const STEERING_SKIP_REASON = "Skipped because new user input is waiting.";

/** 仅匹配运行时拦截产生的完整结果，不能把含有相同字样的工具输出或真实错误算作跳过。 */
export function isSteeringSkipResult(result: unknown): boolean {
  if (!result || typeof result !== "object" || !("content" in result) || !("details" in result)) return false;
  const { content, details } = result;
  if (!details || typeof details !== "object" || Array.isArray(details) || Object.keys(details).length) return false;
  return Array.isArray(content) && content.length === 1 &&
    content[0]?.type === "text" && content[0].text === STEERING_SKIP_REASON;
}

/**
 * 工具结果的文本副本只保留媒体元信息。完整 payload 仍由 toolResult 保存，
 * 避免视频等 base64 在界面、搜索文本和持久化请求中重复膨胀。
 */
export function toolResultText(result: unknown, space?: number): string {
  if (typeof result === "string") return result;
  return JSON.stringify(result, function (key, value) {
    if (typeof value !== "string") return value;
    const mediaData = key === "data" && (
      this.type === "image" || this.type === "audio" ||
      typeof this.mimeType === "string" || typeof this.media_type === "string"
    );
    if (mediaData || key === "dataBase64" || /^data:[^,]*;base64,/i.test(value)) {
      return `[media payload: ${value.length} chars]`;
    }
    return value;
  }, space) ?? "";
}

/** 兼容旧队列：只缩减工具消息的冗余文本，不修改原始结果或消息身份。 */
export function compactToolMessage<T>(message: T): T {
  if (!message || typeof message !== "object") return message;
  const row = message as Record<string, unknown>;
  if (row.role !== "tool" || typeof row.content !== "string" ||
      row.content.length <= 64 * 1024 || !row.toolResult ||
      typeof row.toolResult !== "object") return message;
  const content = toolResultText(row.toolResult);
  return content.length < row.content.length ? { ...message, content } : message;
}
