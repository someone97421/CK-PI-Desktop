import { normalizeContext, type Message } from "@earendil-works/pi-ai";
import { inlineMediaSizeError, isMediaReference, mediaReferenceBlock, type MediaReference, type SessionThinkingLevel } from "@pi-desktop/shared";
import { assistantContent } from "./agent-messages.js";
import { classifyAgentError } from "./agent-errors.js";
import { omitThinkingModel, requestThinkingLevel } from "./thinking-level.js";
import { clampOutputToContext } from "./output-cap.js";
import {
  buildProviderModel, copilotRequestHeaders, createProviderModels, mediaCapabilitiesForProvider,
  providerRequestFetch, type RuntimeProviderConfig,
} from "./provider-binding.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";

function audioRequestError(error: unknown, provider: RuntimeProviderConfig): Error {
  const { code, message, details } = classifyAgentError(error);
  const status = details?.providerStatus;
  const prefix = "音频模型调用失败";
  if (typeof status !== "number") return new Error(code === "PROVIDER_ERROR" ? prefix : `${prefix}（${code}）`);
  // 只展示参数错误的原因，认证和服务端异常不回显响应正文。
  const label = `${prefix}（HTTP ${status}）`;
  if (status !== 400 && status !== 422) return new Error(label);
  const reason = provider.apiKey ? message.replaceAll(provider.apiKey, "[REDACTED]") : message;
  return new Error(`${label}：${reason.replace(/data:audio\/[^\s"']+|[A-Za-z0-9+/=_-]{64,}/g, "[REDACTED]").slice(0, 400)}`);
}

export async function inferAudio(input: {
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  systemPrompt: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  text: string;
  mediaRef: MediaReference;
  name: string;
  signal?: AbortSignal;
}): Promise<string> {
  const { mediaRef, systemPrompt, history, text, signal } = input;
  signal?.throwIfAborted();
  if (!isMediaReference(mediaRef) || !mediaRef.mimeType.startsWith("audio/") || !mediaRef.size) {
    throw new Error("音频附件无效或为空");
  }
  const provider = { ...input.provider, modelConfig: input.provider.modelConfig && {
    ...input.provider.modelConfig, webSearch: false,
  } };
  const capabilities = mediaCapabilitiesForProvider(provider);
  if (!capabilities.supportsAudio) throw new Error("当前模型不支持原生音频输入");
  const sizeError = inlineMediaSizeError(mediaRef.size, mediaRef.mimeType, capabilities);
  if (sizeError) throw new Error(sizeError);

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
  // 录音仅内联；Chat Completions 的音频本身就只走内联。
  const audio = { ...mediaReferenceBlock(mediaRef), name: input.name, voice: capabilities.supportsVoiceInput };
  messages.push({ role: "user", timestamp: Date.now(), content: text.trim()
    ? [{ type: "text", text }, audio] : [audio] });
  const context = normalizeContext({ systemPrompt, messages });
  const options = withProviderHeaders({
    signal, maxRetries: 0, disableContinuation: true,
    reasoning: requestThinkingLevel(model, input.thinkingLevel),
    maxTokens: clampOutputToContext(model, context, undefined),
    fetch: providerRequestFetch(model.api, undefined, provider.authKind),
  }, mergeProviderHeaders(copilotRequestHeaders(provider, context), provider.headers), model.api);

  let result;
  try {
    result = await createProviderModels(provider, model).streamSimple(model, context, options).result();
  } catch (error) {
    signal?.throwIfAborted();
    throw audioRequestError(error, provider);
  }
  signal?.throwIfAborted();
  if (result.stopReason === "aborted") throw new DOMException("音频模型调用已取消", "AbortError");
  if (result.stopReason === "length") throw new Error("音频模型输出超出长度限制");
  if (result.stopReason !== "stop") throw audioRequestError(result, provider);
  const answer = assistantContent(result.content).text.trim();
  if (!answer) throw new Error("音频模型未返回文本");
  return answer;
}
