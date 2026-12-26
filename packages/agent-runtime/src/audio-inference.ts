import { normalizeContext, type Message } from "@earendil-works/pi-ai";
import { inlineMediaSizeError, isMediaReference, mediaInlineBytes, mediaReferenceBlock, supportsMediaMime, type MediaReference, type SessionThinkingLevel } from "@pi-desktop/shared";
import { assistantContent } from "./agent-messages.js";
import { classifyAgentError } from "./agent-errors.js";
import { omitThinkingModel, requestThinkingLevel } from "./thinking-level.js";
import { clampOutputToContext } from "./output-cap.js";
import {
  buildProviderModel, copilotRequestHeaders, createProviderModels, mediaCapabilitiesForProvider,
  providerRequestFetch, type RuntimeProviderConfig,
} from "./provider-binding.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";

export class MediaSizeError extends Error {}

function mediaRequestError(error: unknown, provider: RuntimeProviderConfig, labelName: string): Error {
  const { code, message, details } = classifyAgentError(error);
  const status = details?.providerStatus;
  const prefix = `${labelName}模型调用失败`;
  if (status === 413 || (status === undefined && /(?:媒体|素材|音频文件|视频文件|请求体积).{0,48}超过.{0,48}上限/.test(message))) {
    return new MediaSizeError(`${labelName}辅助理解：素材或请求体积超过传输上限。`);
  }
  if (typeof status !== "number") {
    if (/文件托管|图床|上传失败/.test(message)) return new Error(`${prefix}：请检查文件托管是否已开启并可用，或改用 Base64。`);
    return new Error(code === "PROVIDER_ERROR" ? prefix : `${prefix}（${code}）`);
  }
  // 只展示参数错误的原因，认证和服务端异常不回显响应正文。
  const label = `${prefix}（HTTP ${status}）`;
  if (status !== 400 && status !== 422) return new Error(label);
  const reason = provider.apiKey ? message.replaceAll(provider.apiKey, "[REDACTED]") : message;
  return new Error(`${label}：${reason.replace(/(?:data:(?:audio|video|image)\/|https?:\/\/)[^\s"']+|[A-Za-z0-9+/=_-]{64,}/g, "[REDACTED]").slice(0, 400)}`);
}

export async function inferMedia(input: {
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  systemPrompt: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  text: string;
  mediaRef: MediaReference;
  pointingImages?: MediaReference[];
  name: string;
  signal?: AbortSignal;
}): Promise<string> {
  const { mediaRef, systemPrompt, history, text, signal } = input;
  signal?.throwIfAborted();
  if (!isMediaReference(mediaRef) || !/^(audio|video)\//.test(mediaRef.mimeType) || !mediaRef.size) {
    throw new Error("音视频附件无效或为空");
  }
  const provider = { ...input.provider, modelConfig: input.provider.modelConfig && {
    ...input.provider.modelConfig, webSearch: false,
  } };
  const capabilities = mediaCapabilitiesForProvider(provider);
  const kind = mediaRef.mimeType.startsWith("video/") ? "视频" : "音频";
  if (!supportsMediaMime(mediaRef.mimeType, capabilities)) throw new Error(`当前模型不支持原生${kind}输入`);
  if (mediaInlineBytes(mediaRef.size, mediaRef.mimeType, capabilities)) {
    const sizeError = inlineMediaSizeError(mediaRef.size, mediaRef.mimeType, capabilities);
    if (sizeError) throw new MediaSizeError(sizeError);
  }

  const providerModel = buildProviderModel(provider);
  const model = input.thinkingLevel === "omit" ? omitThinkingModel(providerModel) : providerModel;
  const messages = history.map<Message>(({ role, text }, timestamp) => role === "user"
    ? { role, content: text, timestamp }
    : {
      role, content: [{ type: "text", text }], timestamp, stopReason: "stop",
      api: model.api, provider: model.provider, model: model.id,
      usage: {
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    });
  const media = [mediaReferenceBlock(mediaRef), ...(input.pointingImages ?? []).map(mediaReferenceBlock)];
  messages.push({ role: "user", timestamp: Date.now(), content: text.trim()
    ? [{ type: "text", text }, ...media] : media });
  const context = normalizeContext({ systemPrompt, messages });
  const options = { ...withProviderHeaders({
    signal, maxRetries: 0, disableContinuation: true,
    reasoning: requestThinkingLevel(model, input.thinkingLevel),
    maxTokens: clampOutputToContext(model, context, undefined),
    fetch: providerRequestFetch(model.api, undefined, provider.authKind),
  }, mergeProviderHeaders(copilotRequestHeaders(provider, context), provider.headers), model.api), requireMedia: true };

  let result;
  try {
    result = await createProviderModels(provider, model).streamSimple(model, context, options).result();
  } catch (error) {
    signal?.throwIfAborted();
    throw mediaRequestError(error, provider, kind);
  }
  signal?.throwIfAborted();
  if (result.stopReason === "aborted") throw new DOMException(`${kind}模型调用已取消`, "AbortError");
  if (result.stopReason === "length") throw new Error(`${kind}模型输出超出长度限制`);
  if (result.stopReason !== "stop") throw mediaRequestError(result, provider, kind);
  const answer = assistantContent(result.content).text.trim();
  if (!answer) throw new Error(`${kind}模型未返回文本`);
  return answer;
}
