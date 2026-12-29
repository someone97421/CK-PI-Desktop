import { getSupportedThinkingLevels, type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type {
  ModelBinding,
  ModelCost,
  ModelExperimentalMetadata,
  ModelInterleaved,
  ModelLimit,
  ModelModalities,
  ModelProviderMetadata,
  ModelReasoningOption,
  SessionThinkingLevel,
  ThinkingProtocol,
  ThinkingLevel,
  AudioTransport,
  VideoTransport,
} from "@pi-desktop/shared";

export type ThinkingCapabilitySet = {
  supportsReasoning: boolean;
  supportedThinkingLevels: readonly ThinkingLevel[];
};

/**
 * Serializable effective model config. Desktop built-ins use models.dev metadata;
 * custom accounts use their saved bindings, while Pi remains the wire runtime.
 * Legacy Pi source tags remain readable.
 */
export type ModelConfig = {
  source: "pi" | "models.dev" | "generic";
  /** 仅手动配置的输出上限，不包括目录或适配器默认值。 */
  configuredMaxOutput?: number;
  /** Published identity before account endpoint or wire-model overrides. */
  transcriptBinding?: { modelId: string; api: string; baseUrl: string };
  inputLimits?: Model<Api>["inputLimits"];
  promptCache?: Model<Api>["promptCache"];
  samplingParams?: Model<Api>["samplingParams"];
  name: string;
  baseUrl: string;
  description?: string;
  family?: string;
  attachment?: boolean;
  supportsAudio?: boolean;
  supportsVideo?: boolean;
  responsesTransport?: ModelBinding["responsesTransport"];
  responsesWsIdleMinutes?: ModelBinding["responsesWsIdleMinutes"];
  imageTransport?: VideoTransport;
  audioTransport?: AudioTransport;
  videoTransport?: VideoTransport;
  maxInlineAudioMB?: number;
  maxInlineVideoMB?: number;
  reasoning: boolean;
  reasoningOptions?: ModelReasoningOption[];
  thinkingProtocol?: ThinkingProtocol;
  /** Explicit binding override, separate from published adapter compatibility. */
  supportsReasoningEffort?: boolean | null;
  supportedThinkingLevels?: readonly ThinkingLevel[];
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  toolCall?: boolean;
  structuredOutput?: boolean;
  temperature?: boolean;
  knowledge?: string;
  releaseDate?: string;
  lastUpdated?: string;
  modalities?: ModelModalities;
  openWeights?: boolean;
  limit?: ModelLimit;
  /** Pi's native request pricing, including tiers; never reconstruct it from UI prices. */
  nativeCost?: Model<Api>["cost"];
  cost?: ModelCost & {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  };
  interleaved?: ModelInterleaved;
  status?: string;
  experimental?: ModelExperimentalMetadata;
  provider?: ModelProviderMetadata;
  /** Original models.dev provider metadata; kept separate from pi-ai's provider ID. */
  catalogProvider?: ModelProviderMetadata;
  /** Adapter-facing subset; models.dev modalities remain complete above. */
  input: Array<"text" | "image">;
  /** Published context window retained only as a fallback, not an override cap. */
  catalogContextWindow?: number;
  ceilingContextWindow?: number;
  contextWindow: number;
  maxTokens: number;
  /**
   * Opt-in for the provider-hosted web search tool. Set from the model
   * binding when the user enables native web search for this model; the
   * adapter attaches the vendor tool and extracts its stream blocks only
   * when this is true.
   */
  webSearch?: boolean;
  headers?: Record<string, string>;
  compat?: Record<string, unknown>;
  /**
   * Wire API pinned by the catalog for this model (e.g. "openai-responses").
   * When present it wins over the provider-wide apiStyle (see #105).
   */
  api?: string;
};

/** Agent bookkeeping value: omit is stored as off so pi-ai does not synthesize a level. */
export function agentThinkingLevel(level: SessionThinkingLevel): ThinkingLevel {
  return level === "omit" ? "off" : level;
}

const THINKING_OMITTED = Symbol("pi-desktop.thinkingOmitted");

/** 只调整请求副本；部分兼容格式即使 off 映射为空也会强制发送关闭开关。 */
export function omitThinkingModel<T extends { api?: Api; compat?: object; thinkingLevelMap?: Partial<Record<string, string | null>> }>(
  model: T,
): T {
  return {
    ...model,
    ...(model.api === "openai-completions" && {
      compat: { ...model.compat, thinkingFormat: "openai", supportsReasoningEffort: false },
    }),
    thinkingLevelMap: { ...model.thinkingLevelMap, off: null },
    [THINKING_OMITTED]: true,
  };
}

/** Omit survives model copies but never reaches the request body. */
export function isThinkingOmitted(model: object): boolean {
  return (model as Record<symbol, unknown>)[THINKING_OMITTED] === true;
}

/** Normalize only after resolving the physical request model; never mutate preferences. */
export function effectiveThinkingLevel(
  model: Model<Api>,
  requested: SessionThinkingLevel,
): SessionThinkingLevel {
  return requested !== "omit" && getSupportedThinkingLevels(model).includes(requested) ? requested : "omit";
}

/** Simple requests encode off by omitting reasoning, unlike Agent bookkeeping. */
export function requestThinkingLevel(
  model: Model<Api>,
  requested: SessionThinkingLevel,
): SimpleStreamOptions["reasoning"] {
  const effective = effectiveThinkingLevel(model, requested);
  return effective === "off" || effective === "omit" ? undefined : effective;
}

/** 不支持的等级不映射到其他档位，交由服务端决定。 */
export function clampThinkingLevel(
  capabilities: ThinkingCapabilitySet,
  requested: SessionThinkingLevel,
): SessionThinkingLevel {
  if (requested === "omit" || (!capabilities.supportsReasoning && requested !== "off")) return "omit";
  return capabilities.supportedThinkingLevels?.includes(requested) ? requested : "omit";
}

/** 简单调用必须同时切换模型映射；只清空 reasoning 会让适配器补回 none。 */
export function simpleRequestThinking(model: Model<Api>, capabilities: ThinkingCapabilitySet, requested: SessionThinkingLevel) {
  const level = effectiveThinkingLevel(model, clampThinkingLevel(capabilities, requested));
  return {
    model: level === "omit" ? omitThinkingModel(model) : model,
    reasoning: level === "omit" || level === "off" ? undefined : level,
  };
}
