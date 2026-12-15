import type { ExternalMediaReference } from "@pi-desktop/shared";

/** pi-ai 以图片块承载二进制，在最终请求上按实际协议还原媒体类型。 */
export function applyOpenAIMediaInput(payload: unknown, files: ReadonlyMap<string, ExternalMediaReference>): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const record = payload as Record<string, unknown>;
  const key = Array.isArray(record.input) ? "input" : "messages";
  const items = record[key];
  if (!Array.isArray(items)) return payload;
  const found = new Set<string>();
  const messages = items.map((message: Record<string, unknown>) => {
    if (message.role !== "user" || !Array.isArray(message.content)) return message;
    return { ...message, content: message.content.map((part: Record<string, unknown>) => {
      if (key === "input") {
        const url = part.image_url;
        if (part.type !== "input_image" || typeof url !== "string" || !url.startsWith("data:audio/")) return part;
        const wav = "data:audio/wav;base64,";
        if (url.startsWith(wav)) return { type: "input_audio", input_audio: { data: url.slice(wav.length), format: "wav" } };
        return { type: "input_audio", audio_url: url.replace(/^data:audio\/m4a;/, "data:audio/mp4;") };
      }
      const image = part.image_url as { url?: unknown } | undefined;
      if (part.type !== "image_url" || typeof image?.url !== "string") return part;
      const match = /^data:(audio|video)\/([^;,]+);base64,/.exec(image.url);
      if (!match) return part;
      const data = image.url.slice(match[0].length);
      if (match[1] === "audio") {
        const format = match[2] === "mpeg" ? "mp3" : match[2] === "mp4" ? "m4a" : match[2];
        return { type: "input_audio", input_audio: { data, format } };
      }
      const ref = files.get(data);
      if (ref) found.add(data);
      return { type: "video_url", video_url: { url: ref?.url ?? image.url } };
    }) };
  });
  if (found.size !== files.size) throw new Error("请求未包含全部视频链接，请检查模型媒体能力与适配器版本。");
  return { ...record, [key]: messages };
}
