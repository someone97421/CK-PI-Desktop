import type { AudioTransport, ExternalMediaReference } from "@pi-desktop/shared";

/** pi-ai 以图片块承载二进制，在最终请求上按实际协议还原媒体类型。 */
export function applyOpenAIMediaInput(
  payload: unknown,
  files: ReadonlyMap<string, ExternalMediaReference>,
  audioTransport?: AudioTransport,
): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const record = payload as Record<string, unknown>;
  const responses = Array.isArray(record.input);
  const key = responses ? "input" : "messages";
  const items = record[key];
  if (!Array.isArray(items)) return payload;
  const found = new Set<string>();
  const messages = items.map((message: Record<string, unknown>) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return message;
    return { ...message, content: message.content.map((part: Record<string, unknown>) => {
      if (part.type !== (responses ? "input_image" : "image_url")) return part;
      const url = responses ? part.image_url : (part.image_url as { url?: unknown } | undefined)?.url;
      if (typeof url !== "string") return part;
      const match = /^data:(image|audio|video)\/([^;,]+);base64,/.exec(url);
      if (!match) return part;
      const data = url.slice(match[0].length);
      const ref = files.get(data);
      if (ref) found.add(data);
      if (match[1] === "image") return ref ? { ...part, image_url: ref.url } : part;
      if (match[1] === "video") {
        const videoUrl = ref?.url ?? url;
        return responses ? { type: "input_video", video_url: videoUrl }
          : { type: "video_url", video_url: { url: videoUrl } };
      }
      if (responses && (ref || audioTransport !== "data-format")) {
        return { type: "input_audio", audio_url: ref?.url ?? url.replace(/^data:audio\/m4a;/, "data:audio/mp4;") };
      }
      const format = match[2] === "mpeg" ? "mp3" : match[2] === "mp4" ? "m4a" : match[2];
      return { type: "input_audio", input_audio: { data, format } };
    }) };
  });
  if (found.size !== files.size) throw new Error("请求未包含全部媒体链接，请检查模型媒体能力与适配器版本。");
  return { ...record, [key]: messages };
}
