import { createAssistantMessageEventStream, type AssistantMessage, type AssistantMessageEventStream, type TranscriptContext, type Model, type Api, type Message, type ImageContent, type ProviderStreams, type StreamOptions } from "@earendil-works/pi-ai";
import { randomUUID } from "node:crypto";
import {
  GEMINI_EXTERNAL_FILE_BYTES, GEMINI_INLINE_REQUEST_BYTES, base64ByteLength, inlineMediaSizeError,
  mediaUploadOptions, mediaReferenceBlock, mediaReferenceOf, externalMediaReferenceOf, mediaMimeType, supportsMediaMime,
  type ExternalMediaReference, type FileHostingSettings, type MediaInputCapabilities, type MediaReference,
} from "@pi-desktop/shared";
import { mediaStore, type MediaStore } from "./media-store.js";
import { applyGoogleMediaUrls } from "./google-media-url.js";
import { applyOpenAIMediaInput } from "./openai-media-input.js";
import { uploadMedia } from "./video-upload.js";
import { recordRejectedMedia } from "./attachment-recovery.js";

function findLastMessageIndex(messages: readonly Message[], predicate: (message: Message) => boolean): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (predicate(messages[index])) return index;
  }
  return -1;
}

const GEMINI_2_0_MODEL = /(?:^|\/)gemini-2\.0(?:-|$)/i;

function mediaUrlRejected(message = ""): boolean {
  const explicitBadRequest = /(?:^|[\s({"'])(?:http[\s/]+|status(?:[\s:=]+code)?[\s:=]*|code["']?\s*[:=]\s*)400\b|^\s*400\b|INVALID_ARGUMENT/i.test(message);
  if (!explicitBadRequest && /(?:^|[\s({"'])(?:http[\s/]+|status(?:[\s:=]+code)?[\s:=]*|code["']?\s*[:=]\s*)(?:401|403|429|5\d\d)\b|^\s*(?:401|403|429|5\d\d)\b|unauthenticated|permission[_ ]denied|invalid[_ ]api[_ ]key|quota|rate[_ ]limit|resource[_ ]exhausted|overloaded/i.test(message)) {
    return false;
  }
  return /file[_ ]?(?:data|uri)|inline[_ ]?data|(?:remote|external)[_ ]?(?:url|uri|file|media|link)|(?:fetch|download|access|retriev|load|read)\w*[^\n]{0,70}(?:url|uri|media|file)|(?:url|uri)[^\n]{0,60}(?:invalid|unsupported|not supported|fetch)|不支持[^\n]{0,20}(?:外链|外部链接|外部文件|文件链接|远程文件|URL|fileData|fileUri)|(?:无法|不能)(?:获取|下载|拉取|读取)[^\n]{0,20}(?:外链|链接|URL|文件|媒体)/i.test(message);
}

type JsonRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonRecord => !!value && typeof value === "object" && !Array.isArray(value);
const isAvMime = (mime: string) => mime.startsWith("audio/") || mime.startsWith("video/");

/** 实际 payload 超预算时仅省略 Base64 音视频，不动外链 fileData/URL、图片和文本；返回精确字节数。 */
function stripInlineAvPayload(payload: unknown, budget: number, bytes: number, sources: Map<string, string>) {
  const notice = (data: string) => [sources.get(data), `[媒体未载入：实际请求超过 ${budget / 1_000_000} MB 上限。]`].filter(Boolean).join("\n");
  if (!isRecord(payload)) return { payload, bytes };
  if (Array.isArray(payload.contents)) {
    const contents = payload.contents.map(item => {
      if (!isRecord(item) || !Array.isArray(item.parts)) return item;
      const parts = item.parts.map((part: unknown) => {
        if (bytes <= budget || !isRecord(part) || !isRecord(part.inlineData) ||
            typeof part.inlineData.mimeType !== "string" || !isAvMime(part.inlineData.mimeType) ||
            typeof part.inlineData.data !== "string") return part;
        const replacement = { text: notice(part.inlineData.data) };
        bytes -= Buffer.byteLength(JSON.stringify(part), "utf8") - Buffer.byteLength(JSON.stringify(replacement), "utf8");
        return replacement;
      });
      return { ...item, parts };
    });
    return { payload: { ...payload, contents }, bytes };
  }
  const responses = Array.isArray(payload.input);
  const key = responses ? "input" : "messages";
  if (!Array.isArray(payload[key])) return { payload, bytes };
  const items = (payload[key] as unknown[]).map(item => {
    if (!isRecord(item) || !Array.isArray(item.content)) return item;
    const content = item.content.map((part: unknown) => {
      if (bytes <= budget || !isRecord(part)) return part;
      const audioData = isRecord(part.input_audio) ? part.input_audio.data : undefined;
      const videoUrl = typeof part.video_url === "string" ? part.video_url
        : isRecord(part.video_url) ? part.video_url.url : undefined;
      const imageUrl = isRecord(part.image_url) ? part.image_url.url : undefined;
      const urls = [part.audio_url, videoUrl, imageUrl];
      const inlineUrl = urls.find((url): url is string => typeof url === "string" &&
        (url.startsWith("data:audio/") || url.startsWith("data:video/")));
      const data = part.type === "input_audio" && typeof audioData === "string" ? audioData : inlineUrl?.slice(inlineUrl.indexOf(",") + 1);
      if (!data) return part;
      const replacement = { type: responses ? "input_text" : "text", text: notice(data) };
      bytes -= Buffer.byteLength(JSON.stringify(part), "utf8") - Buffer.byteLength(JSON.stringify(replacement), "utf8");
      return replacement;
    });
    return { ...item, content };
  });
  return { payload: { ...payload, [key]: items }, bytes };
}

/** 辅助媒体理解可传 requireMedia：素材因体积被省略时直接报错，不把缺失提示发给模型。 */
export type MediaRequestOptions = StreamOptions & { requireMedia?: boolean };

export function withMediaInput(
  adapter: ProviderStreams,
  capabilities: MediaInputCapabilities,
  requestLimitBytes?: number,
  store: MediaStore = mediaStore,
  fileHosting?: FileHostingSettings,
): ProviderStreams {
  // Session-scoped memory: avoid repeating a 400 round-trip on every turn after a gateway rejects fileData.
  let preferInline = false;
  const toolAudio = new WeakSet<ImageContent>();
  const sourceTexts = new WeakMap<ImageContent, string>();

  function omissionText(part: ImageContent, notice: string) {
    const source = sourceTexts.get(part);
    return { type: "text" as const, text: source ? `${source}\n${notice}` : notice };
  }

  function uploadFor(part: ImageContent, model: Model<Api>, inline = false) {
    if (inline || preferInline) return undefined;
    if (toolAudio.has(part) && fileHosting?.enabled !== true && model.api !== "openai-responses") return undefined;
    const upload = mediaUploadOptions(part.mimeType, { ...capabilities, supportsVision: model.input.includes("image") });
    if (upload?.inlineFallback && (GEMINI_2_0_MODEL.test(model.id) ||
      (mediaReferenceOf(part)?.size ?? Buffer.byteLength(part.data, "base64")) > upload.maxBytes)) return undefined;
    return upload;
  }

  function extraInlineBytes(part: ImageContent, model: Model<Api>, inline = false): number {
    if (uploadFor(part, model, inline)) return -part.data.length;
    const ref = mediaReferenceOf(part);
    return ref ? base64ByteLength(ref.size) : 0;
  }

  function estimate(context: TranscriptContext, model: Model<Api>, inline = false): number {
    let bytes = Buffer.byteLength(JSON.stringify(context), "utf8");
    for (const message of context.messages) {
      if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") continue;
      for (const part of message.content) if (part.type === "image") bytes += extraInlineBytes(part, model, inline);
    }
    return bytes;
  }

  function prepare(model: Model<Api>, context: TranscriptContext, forceInline = false, requireMedia = false) {
    const gemini = model.api === "google-generative-ai";
    const chat = model.api === "openai-completions";
    const responses = model.api === "openai-responses";
    const inputs = { ...capabilities, supportsVision: model.input.includes("image") };
    const lastRequest = findLastMessageIndex(context.messages, message => message.role === "assistant" ||
      (message.role === "user" && !("runtimeReminder" in message)));
    let hasMedia = false;
    const externalFiles = new Map<string, ExternalMediaReference>();
    let externalError: Error | undefined;
    let messages: Message[] = context.messages.map((message, index) => {
      if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") return message;
      return { ...message, content: message.content.map((part) => {
        const mediaRef = mediaReferenceOf(part);
        if (mediaRef) {
          const sourceText = part.type === "text" && part.text !== mediaReferenceBlock(mediaRef).text ? part.text : undefined;
          // 工具摘要与原件共用一个块；非原生模型只接收摘要，不暴露附件存储引用。
          if (part.type === "text" && !supportsMediaMime(mediaRef.mimeType, inputs) && sourceText !== undefined) {
            return { type: "text" as const, text: sourceText };
          }
          const imagePart: ImageContent = { type: "image", data: "", mimeType: mediaRef.mimeType, ...{ mediaRef } };
          if (sourceText !== undefined) sourceTexts.set(imagePart, sourceText);
          part = imagePart;
        }
        if (((message.role === "toolResult" && message.toolName !== "Read") ||
             (message.role === "user" && "pluginTaskReport" in message && message.pluginTaskReport === true)) &&
            part.type === "image" && part.mimeType.startsWith("audio/")) {
          if (!responses && index < lastRequest && !("pluginTurnReport" in message && message.pluginTurnReport === true)) {
            return { type: "text" as const, text: "[历史工具音频未附带]" };
          }
          toolAudio.add(part);
        }
        const mediaUrl = externalMediaReferenceOf(part);
        if (mediaUrl) {
          if (mediaUrl.expiresAt !== undefined && mediaUrl.expiresAt <= Date.now()) {
            return { type: "text" as const, text: `[外部媒体 ${mediaUrl.mimeType} 的临时链接已过期，本次未附带素材；需要继续理解时请重新上传原文件。]` };
          }
          const supported = supportsMediaMime(mediaUrl.mimeType, inputs) &&
            (gemini || responses || (chat && mediaUrl.mimeType.startsWith("video/")));
          if (!supported || (gemini && GEMINI_2_0_MODEL.test(model.id))) {
            if (index < lastRequest) return { type: "text" as const, text: `[历史外部媒体 ${mediaUrl.mimeType}：当前模型不支持该链接]` };
            externalError = new Error("当前模型不支持此媒体的外部 URL 输入，请切换支持的模型或使用本地附件。");
          }
          const marker = `pi-external-media:${randomUUID()}`;
          externalFiles.set(marker, mediaUrl);
          hasMedia = true;
          part = { type: "image", data: marker, mimeType: mediaUrl.mimeType };
        }
        if (part.type !== "image") return part;
        const image = part.mimeType.startsWith("image/");
        if (image && !inputs.supportsVision) return { type: "text" as const, text: "[图片附件：当前模型未启用图片理解能力]" };
        if (image && !responses) return part;
        if (!supportsMediaMime(part.mimeType, inputs)) {
          return { type: "text" as const, text: `[媒体附件 ${part.mimeType}：当前模型未启用对应理解能力]` };
        }
        if (!mediaUrl) {
          const upload = uploadFor(part, model, forceInline);
          const size = mediaRef?.size ?? Buffer.byteLength(part.data, "base64");
          const error = upload
            ? size > upload.maxBytes ? `媒体文件超过当前传输方式的 ${(upload.maxBytes / 1_000_000).toFixed(0)}MB 上限。` : undefined
            : inlineMediaSizeError(size, part.mimeType, capabilities);
          if (error && requireMedia) externalError ??= new Error(error);
          if (error && toolAudio.has(part)) return omissionText(part, `[工具音频未附带：${error}]`);
          if (error && index < lastRequest) return omissionText(part, `[历史媒体未附带：${error}]`);
          if (error && isAvMime(part.mimeType)) return omissionText(part, `[媒体未载入：${error}]`);
          if (error) externalError = new Error(error);
        }
        hasMedia = true;
        return part;
      }) };
    });

    const hasPayload = messages.some((message) =>
      (message.role === "user" || message.role === "toolResult") &&
      Array.isArray(message.content) && message.content.some((part) => part.type === "image"));
    const budget = requestLimitBytes ?? (gemini && hasPayload ? GEMINI_INLINE_REQUEST_BYTES : undefined);
    if (budget !== undefined) {
      let estimatedBytes = estimate({ ...context, messages }, model, forceInline);
      const newestRead = findLastMessageIndex(messages, (message) => message.role === "toolResult" && message.toolName === "Read");
      let budgetTrimmed = false;
      const trimPass = (exemptNewestRead: boolean) => {
        for (let index = 0; index < messages.length && estimatedBytes > budget; index += 1) {
          if (exemptNewestRead && index === newestRead && index >= lastRequest) continue;
          const message = messages[index];
          if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") continue;
          const content = message.content.map((part) => {
            if (estimatedBytes <= budget || part.type !== "image" || externalFiles.has(part.data) ||
                uploadFor(part, model, forceInline) ||
                (!isAvMime(part.mimeType) && !(exemptNewestRead && message.role === "toolResult" && message.toolName === "Read"))) return part;
            budgetTrimmed = true;
            const kind = isAvMime(part.mimeType) ? "音视频" : "媒体";
            const notice = omissionText(part, `[${kind}未载入：请求超过 ${budget / 1_000_000} MB 上限，本次未附带 ${part.mimeType} 二进制。]`);
            estimatedBytes += Buffer.byteLength(JSON.stringify(notice), "utf8") - Buffer.byteLength(JSON.stringify(part), "utf8") - extraInlineBytes(part, model, forceInline);
            return notice;
          });
          messages[index] = { ...message, content };
        }
      };
      // 先省略较早素材保留最近 Read，仍超预算时再省略最近 Read，不阻断整轮。
      trimPass(true);
      trimPass(false);
      if (requireMedia && budgetTrimmed) externalError ??= new Error(`媒体素材合计超过请求体积上限（${(budget / 1_000_000).toFixed(0)}MB）`);
    }

    function fetchedSize(part: ImageContent): number {
      const external = externalFiles.get(part.data);
      if (external) return external.size ?? 0;
      if (!uploadFor(part, model, forceInline)) return 0;
      return mediaReferenceOf(part)?.size ?? Buffer.byteLength(part.data, "base64");
    }
    if (gemini) {
      let fetchedBytes = messages.reduce((total, message) => total + (
        (message.role === "user" || message.role === "toolResult") && Array.isArray(message.content)
          ? message.content.reduce((sum, part) => sum + (part.type === "image" ? fetchedSize(part) : 0), 0) : 0), 0);
      const newestExternal = findLastMessageIndex(messages, (message) =>
        (message.role === "user" || message.role === "toolResult") && Array.isArray(message.content) &&
        message.content.some((part) => part.type === "image" && (externalFiles.has(part.data) || fetchedSize(part) > 0)));
      messages = messages.map((message, index) => {
        if (fetchedBytes <= GEMINI_INLINE_REQUEST_BYTES || index === newestExternal ||
            (message.role !== "user" && message.role !== "toolResult") || !Array.isArray(message.content)) return message;
        return { ...message, content: message.content.map((part) => {
          const size = part.type === "image" ? fetchedSize(part) : 0;
          if (!size || fetchedBytes <= GEMINI_INLINE_REQUEST_BYTES) return part;
          fetchedBytes -= size;
          return { type: "text" as const, text: "[为控制 Gemini 获取文件总量，本次未附带较早的外链媒体；需要重新理解时请再次附加素材。]" };
        }) };
      });
      if (fetchedBytes > GEMINI_INLINE_REQUEST_BYTES) externalError = new Error("外部媒体文件合计超过 Gemini 100MB 获取上限，请减少素材。");
    }

    if (hasMedia) {
      // 工具结果保留来源文本，媒体按原顺序放到相邻 user 内容中。
      const lifted: Message[] = [];
      let pending: ImageContent[] = [];
      let timestamp = 0;
      const flush = () => {
        if (pending.length === 0) return;
        lifted.push({ role: "user", content: [
          { type: "text", text: "以下是前述工具提供的媒体素材，来源和文件顺序见工具结果。" }, ...pending,
        ], timestamp });
        pending = [];
      };
      for (const message of messages) {
        if (message.role !== "toolResult") {
          flush();
          lifted.push(message);
          continue;
        }
        timestamp = message.timestamp;
        lifted.push({ ...message, content: message.content.filter((part) => {
          if (part.type !== "image" || (!responses && !mediaMimeType(part.mimeType) && !externalFiles.has(part.data))) return true;
          pending.push(part);
          return false;
        }) });
      }
      flush();
      messages = lifted;
    }
    const wireModel = hasMedia && !model.input.includes("image") ? { ...model, input: [...model.input, "image" as const] } : model;
    const retained = new Set(messages.flatMap((message) =>
      (message.role === "user" || message.role === "toolResult") && Array.isArray(message.content)
        ? message.content.flatMap((part) => part.type === "image" ? [part.data] : []) : []));
    for (const marker of externalFiles.keys()) if (!retained.has(marker)) externalFiles.delete(marker);
    if (gemini && [...externalFiles.values()].some(file => (file.size ?? 0) > GEMINI_EXTERNAL_FILE_BYTES)) {
      externalError = new Error("Gemini 外链单文件上限为 15 MB，请附加本地原文件以使用 Base64。");
    }
    return { model: wireModel, context: { ...context, messages }, hasMedia: hasMedia || (gemini && hasPayload),
      budget, externalFiles, externalError, sources: new Map<string, string>() };
  }

  function hydrateAndStream(
    model: Model<Api>, rawContext: TranscriptContext, options: MediaRequestOptions | undefined,
    start: (prepared: ReturnType<typeof prepare>, context: TranscriptContext, files: Map<string, ExternalMediaReference>) => AssistantMessageEventStream,
  ): AssistantMessageEventStream {
    const requireMedia = options?.requireMedia === true;
    const initial = prepare(model, rawContext, preferInline, requireMedia);
    const needsHydration = initial.context.messages.some((message) =>
      (message.role === "user" || message.role === "toolResult") && Array.isArray(message.content) &&
      message.content.some((part) => mediaReferenceOf(part) || (part.type === "image" &&
        !initial.externalFiles.has(part.data) && uploadFor(part, initial.model, preferInline))));
    if (!needsHydration && !initial.externalError) return start(initial, initial.context, initial.externalFiles);

    async function hydrate(prepared: ReturnType<typeof prepare>, inline: boolean) {
      const { model: preparedModel, context, budget, externalFiles } = prepared;
      // 在媒体已移入相邻用户消息后计算总预算，优先保留图片和原工具文本。
      let contextMessages = context.messages;
      let estimatedBytes = budget === undefined ? 0 : estimate(context, preparedModel, inline);
      if (budget !== undefined && estimatedBytes > budget) {
        if (requireMedia) throw new Error(`媒体请求预计超过 ${budget / 1_000_000} MB 上限。`);
        const trim = (predicate: (message: Message, part: ImageContent) => boolean, noticeFor: (part: ImageContent) => { type: "text"; text: string }) => {
          contextMessages = contextMessages.map((message) => {
            if (estimatedBytes <= budget || (message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") return message;
            return { ...message, content: message.content.map((part) => {
              if (estimatedBytes <= budget || part.type !== "image" || !predicate(message, part)) return part;
              const notice = noticeFor(part);
              estimatedBytes += Buffer.byteLength(JSON.stringify(notice), "utf8") - Buffer.byteLength(JSON.stringify(part), "utf8") - extraInlineBytes(part, preparedModel, inline);
              return notice;
            }) };
          });
        };
        trim((_message, part) => toolAudio.has(part),
          () => ({ type: "text" as const, text: "[工具音频未附带：请求体积超限]" }));
        trim((message, _part) => message.role === "user" && "pluginTaskReport" in message && message.pluginTaskReport === true,
          () => ({ type: "text" as const, text: "[工具图片未附带：请求体积超限]" }));
        trim((_message, part) => !externalFiles.has(part.data) && isAvMime(part.mimeType) && !uploadFor(part, preparedModel, inline),
          part => omissionText(part, `[媒体未载入：${part.mimeType} 超出请求体积预算（${(budget / 1_000_000).toFixed(0)}MB），本次未附带此音视频，原有来源文字仍保留。]`));
        if (estimatedBytes > budget) {
          throw new Error(`媒体请求预计超过 ${(budget / 1_000_000).toFixed(0)}MB 上限，请减少附件或缩小素材。`);
        }
      }
      const files = new Map(externalFiles);
      const messages: Message[] = [];
      const sent = new Set<MediaReference>();
      for (const message of contextMessages) {
        options?.signal?.throwIfAborted();
        if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") {
          messages.push(message);
          continue;
        }
        const content = [];
        for (const part of message.content) {
          const ref = mediaReferenceOf(part);
          const upload = part.type === "image" && !externalFiles.has(part.data) ? uploadFor(part, preparedModel, inline) : undefined;
          if (part.type === "image" && upload) {
            const source = ref ?? await store.putBase64(part.data, part.mimeType);
            let uploaded: ExternalMediaReference;
            try {
              uploaded = await uploadMedia(source, store, fileHosting, options?.signal);
            } catch (error) {
              if (!upload.inlineFallback || options?.signal?.aborted) throw error;
              return undefined;
            }
            const marker = `pi-external-media:${randomUUID()}`;
            files.set(marker, uploaded);
            content.push({ type: "image" as const, data: marker, mimeType: source.mimeType });
          } else {
            try {
              const hydrated = ref ? { type: "image" as const, mimeType: ref.mimeType, data: await store.read(ref, options?.signal) } : part;
              const source = part.type === "image" && sourceTexts.get(part);
              if (budget !== undefined && source && hydrated.type === "image") prepared.sources.set(hydrated.data, source);
              content.push(hydrated);
            } catch (error) {
              if (part.type !== "image" || !toolAudio.has(part) || options?.signal?.aborted) throw error;
              content.push({ type: "text" as const, text: "[工具音频未附带：无法读取本地音轨]" });
              continue;
            }
          }
          if (ref) sent.add(ref);
        }
        messages.push({ ...message, content });
      }
      return { messages, files, sent };
    }

    const output = createAssistantMessageEventStream();
    void (async () => {
      try {
        if (initial.externalError) throw initial.externalError;
        const attempts = preferInline ? [true] : [false, true];
        let gatewayRejectedUrl = false;
        for (const inline of attempts) {
          options?.signal?.throwIfAborted();
          const prepared = inline && !preferInline ? prepare(model, rawContext, true, requireMedia) : initial;
          if (prepared.externalError) throw prepared.externalError;
          const attempt = await hydrate(prepared, inline);
          if (!attempt) continue;
          options?.signal?.throwIfAborted();
          const canRetry = !inline && prepared.model.api === "google-generative-ai" && attempt.files.size > prepared.externalFiles.size;
          let published = false;
          let retry = false;
          for await (const event of start(prepared, { ...prepared.context, messages: attempt.messages }, attempt.files)) {
            if (canRetry && !published && event.type === "error" && event.reason === "error" && mediaUrlRejected(event.error.errorMessage)) {
              retry = true;
              gatewayRejectedUrl = true;
              break;
            }
            if (!published && event.type === "error" && event.reason === "error") {
              recordRejectedMedia(event.error, attempt.sent);
            }
            output.push(event);
            published = true;
            if (inline && gatewayRejectedUrl && event.type === "done") preferInline = true;
          }
          if (!retry) break;
        }
        output.end();
      } catch (error) {
        const reason = options?.signal?.aborted ? "aborted" : "error";
        const failed: AssistantMessage = {
          role: "assistant", content: [], api: initial.model.api, provider: initial.model.provider, model: initial.model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: reason, errorMessage: error instanceof Error ? error.message : String(error), timestamp: Date.now(),
        };
        output.push({ type: "error", reason, error: failed });
        output.end(failed);
      }
    })();
    return output;
  }

  function requestOptions<T extends StreamOptions>(options: (T & MediaRequestOptions) | undefined, prepared: ReturnType<typeof prepare>): T | undefined {
    const { budget, externalFiles, hasMedia } = prepared;
    if (budget === undefined && !hasMedia) return options;
    return {
      ...options,
      onPayload: async (payload: unknown, model: Model<Api>) => {
        const translated = model.api === "google-generative-ai" ? applyGoogleMediaUrls(payload, externalFiles)
          : applyOpenAIMediaInput(payload, externalFiles, capabilities.audioTransport);
        const replaced = await options?.onPayload?.(translated, model);
        const current = replaced ?? translated;
        if (budget === undefined) return current;
        let bytes = Buffer.byteLength(JSON.stringify(current), "utf8");
        if (bytes > budget) {
          if (options?.requireMedia) {
            throw new Error(`媒体请求超过 ${(budget / 1_000_000).toFixed(0)}MB 上限（实际 ${(bytes / 1_000_000).toFixed(2)}MB），辅助媒体理解已中止。`);
          }
          const stripped = stripInlineAvPayload(current, budget, bytes, prepared.sources);
          bytes = stripped.bytes;
          if (bytes > budget) {
            throw new Error(`媒体请求 ${(bytes / 1_000_000).toFixed(2)}MB 超过 ${(budget / 1_000_000).toFixed(0)}MB 上限（包含 Base64、历史消息及其他请求内容），请裁剪、转码或分段后重试。`);
          }
          return stripped.payload;
        }
        return current;
      },
    } as T;
  }

  return {
    ...adapter,
    stream(model, context, options) {
      return hydrateAndStream(model, context, options,
        (prepared, hydrated, externalFiles) => adapter.stream(prepared.model, hydrated, requestOptions(options, { ...prepared, externalFiles })));
    },
    streamSimple(model, context, options) {
      return hydrateAndStream(model, context, options,
        (prepared, hydrated, externalFiles) => adapter.streamSimple(prepared.model, hydrated, requestOptions(options, { ...prepared, externalFiles })));
    },
  };
}
