import { randomUUID } from "node:crypto";
import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type HostedSearchContent,
  type JsonObject,
  type TranscriptContext,
  type Model,
  type ProviderStreams,
  type StreamOptions,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { googleRecord as record, prepareGoogleSearchReplay } from "./google-search-replay.js";
import { isThinkingOmitted } from "./thinking-level.js";

const GOOGLE_LEVELS = ["minimal", "low", "medium", "high", "xhigh"] as const;
type GoogleThinkingLevel = (typeof GOOGLE_LEVELS)[number];
const LOW_TO_HIGH = ["low", "medium", "high"] as const;
const MINIMAL_TO_HIGH = ["minimal", ...LOW_TO_HIGH] as const;
const LOW_TO_XHIGH = [...LOW_TO_HIGH, "xhigh"] as const;

type GoogleModelLevelList = readonly [GoogleThinkingLevel, ...GoogleThinkingLevel[]];

const GOOGLE_MODEL_LEVELS = new Map<string, GoogleModelLevelList>([
  ["gemini-4-hydrogen", LOW_TO_XHIGH],
  ["gemini-4-neon", LOW_TO_XHIGH],
  ["gemini-4-carbon", LOW_TO_HIGH],
  ["gemini-4-argon", LOW_TO_HIGH],
  ["gemini-3.8-flash", LOW_TO_HIGH],
  ["gemini-3.7-flash", LOW_TO_HIGH],
  ["gemini-3.6-flash", MINIMAL_TO_HIGH],
  ["gemini-3.5-flash-lite", MINIMAL_TO_HIGH],
  ["gemini-3.1-pro-preview", LOW_TO_HIGH],
  ["gemini-3.1-flash-lite", MINIMAL_TO_HIGH],
  ["gemini-3.1-flash-lite-image", ["minimal", "high"]],
  ["gemini-3-flash-preview", MINIMAL_TO_HIGH],
  ["gemini-3-pro-preview", ["low", "high"]],
  ["gemini-robotics-er-2-preview", MINIMAL_TO_HIGH],
]);

const GOOGLE_MODEL_LEVEL_PATTERNS: ReadonlyArray<readonly [RegExp, GoogleModelLevelList]> = [
  [/^gemini-4-(?:hydrogen|neon)(?:-|$)/, LOW_TO_XHIGH],
  [/^gemini-4-(?:carbon|argon)(?:-|$)/, LOW_TO_HIGH],
  [/^gemini-(?:[4-9]|[1-9]\d)(?:[.-]|$)/, LOW_TO_HIGH],
  [/^gemini-3\.1-flash-lite-image(?:-|$)/, ["minimal", "high"]],
  [/^gemini-3\.[78]-flash(?:-|$)/, LOW_TO_HIGH],
  [/^gemini-3(?:\.\d+)?-flash(?:-|$)/, MINIMAL_TO_HIGH],
  [/^gemini-flash(?:-lite)?-latest$/, MINIMAL_TO_HIGH],
  [/^gemini-3-pro(?:-|$)/, ["low", "high"]],
  [/^gemini-3\.\d+-pro(?:-|$)/, LOW_TO_HIGH],
  [/^gemini-robotics-er-2(?:-|$)/, MINIMAL_TO_HIGH],
];

function normalizedGoogleModelId(model: Model<Api>): string {
  return model.id.trim().toLowerCase().replace(/^.*\//, "");
}

function googleModelLevels(model: Model<Api>): GoogleModelLevelList | undefined {
  const id = normalizedGoogleModelId(model);
  const exact = GOOGLE_MODEL_LEVELS.get(id);
  if (exact) return exact;
  return GOOGLE_MODEL_LEVEL_PATTERNS.find(([pattern]) => pattern.test(id))?.[1];
}

function supportsGoogleThinkingConfig(model: Model<Api>): boolean {
  const id = normalizedGoogleModelId(model);
  if (/^gemini-1(?:\.\d+)?(?:-|$)/.test(id)) return false;
  if (/^gemini-2\.0(?:-|$)/.test(id) && !id.includes("thinking")) return false;
  return true;
}

export const GOOGLE_SEARCH_TOOL_NAME = "GoogleSearch";

/** Normalize wire mappings on a copy of the model, leaving saved bindings intact. */
export function googleThinkingModel<T extends Model<Api>>(model: T): T {
  if (model.api !== "google-generative-ai") return model;
  const supported = googleModelLevels(model);
  const thinkingLevelMap = { ...model.thinkingLevelMap };
  for (const level of [...GOOGLE_LEVELS, "max"] as const) {
    const mapped = thinkingLevelMap[level];
    if (mapped === null) continue;
    // Preserve disabled extended levels from user bindings instead of re-enabling xhigh/max.
    if (mapped === undefined && (level === "xhigh" || level === "max")) continue;
    const requested = GOOGLE_LEVELS.find(candidate => candidate === mapped?.toLowerCase()) ??
      (level === "max" ? "xhigh" : level);
    const rank = GOOGLE_LEVELS.indexOf(requested);
    const wireLevel = supported
      ? (supported.find(candidate => GOOGLE_LEVELS.indexOf(candidate) >= rank) ?? supported[supported.length - 1])
      : (requested === "xhigh" ? "high" : requested);
    if (mapped !== undefined || level !== wireLevel) thinkingLevelMap[level] = wireLevel;
  }
  const compat = { ...model.compat };
  if ("forceAdaptiveThinking" in compat) delete compat.forceAdaptiveThinking;
  return { ...model, thinkingLevelMap, compat };
}

function simpleGoogleThinkingConfig(model: Model<Api>, reasoning: SimpleStreamOptions["reasoning"]) {
  const supported = googleModelLevels(model);
  if (!model.reasoning || !supported || isThinkingOmitted(model)) return undefined;
  const effective = reasoning ? clampThinkingLevel(model, reasoning) : "off";
  if (effective === "off") return { thinkingLevel: supported[0].toUpperCase() };
  const level = model.thinkingLevelMap?.[effective] ?? effective;
  return { includeThoughts: true, thinkingLevel: level.toUpperCase() };
}

/** Pi currently rejects xhigh before calling the payload hook. */
function googleAdapterModel(model: Model<Api>): Model<Api> {
  const thinkingLevelMap = { ...model.thinkingLevelMap };
  let changed = false;
  for (const level of [...GOOGLE_LEVELS, "max"] as const) {
    if (thinkingLevelMap[level] === "xhigh") {
      thinkingLevelMap[level] = "high";
      changed = true;
    }
  }
  return changed ? { ...model, thinkingLevelMap } : model;
}

/** Google SDK hooks preserve its native fetch, signatures and tool conversion. */
export function withGoogleNativeFeatures(adapter: ProviderStreams): ProviderStreams {
  function wrap(
    model: Model<Api>, context: TranscriptContext, options: StreamOptions | undefined,
    start: (context: TranscriptContext, options: StreamOptions) => AssistantMessageEventStream,
    thinkingConfig?: ReturnType<typeof simpleGoogleThinkingConfig>,
  ): AssistantMessageEventStream {
    const output = createAssistantMessageEventStream();
    const replay = prepareGoogleSearchReplay(model, context);
    const nativeSearch = model.webSearch === true &&
      !getCurrentTools(context.messages).some(tool => tool.name === GOOGLE_SEARCH_TOOL_NAME);
    const googleParts: JsonObject[] = [];
    let hasSearchResult = false;
    const queries = new Set<string>();
    const sources = new Map<string, { url: string; title?: string }>();
    const blockId = `google-search-${randomUUID()}`;
    let entryPoint: string | undefined;
    let revision = 0;
    let publishedRevision = 0;
    let lastMessage: AssistantMessage | undefined;
    const observe = (event: unknown) => {
      if (!nativeSearch) return;
      const candidates = record(event)?.candidates;
      const candidate = record(Array.isArray(candidates) ? candidates[0] : undefined);
      const parts = record(candidate?.content)?.parts;
      if (Array.isArray(parts)) {
        for (const part of parts) {
          const data = record(part);
          if (!data) continue;
          googleParts.push(JSON.parse(JSON.stringify(data)) as JsonObject);
          if (data.toolCall || data.toolResponse) revision++;
        }
      }
      const metadata = record(candidate?.groundingMetadata);
      if (!metadata) return;
      const before = JSON.stringify([Array.from(queries), Array.from(sources.values()), entryPoint]);
      if (Array.isArray(metadata.webSearchQueries)) {
        for (const query of metadata.webSearchQueries) {
          if (typeof query === "string" && query.trim()) queries.add(query.trim());
        }
      }
      if (Array.isArray(metadata.groundingChunks)) {
        for (const chunk of metadata.groundingChunks) {
          const web = record(record(chunk)?.web);
          if (typeof web?.uri !== "string" || !/^https?:\/\//i.test(web.uri)) continue;
          const title = typeof web.title === "string" && web.title.trim() ? web.title.trim() : undefined;
          const previous = sources.get(web.uri);
          sources.set(web.uri, { url: web.uri, ...(title || previous?.title ? { title: title ?? previous?.title } : {}) });
        }
      }
      const rendered = record(metadata.searchEntryPoint)?.renderedContent;
      if (typeof rendered === "string" && rendered.trim()) entryPoint = rendered;
      if (JSON.stringify([Array.from(queries), Array.from(sources.values()), entryPoint]) !== before) revision++;
      if (queries.size || sources.size || entryPoint) hasSearchResult = true;
    };
    const decorate = (message: AssistantMessage): AssistantMessage => {
      if (!revision) return message;
      const block: HostedSearchContent = {
        type: "hostedSearch", phase: "web_search_call", blockId,
        status: hasSearchResult || message.stopReason === "stop" || message.stopReason === "toolUse"
          ? "completed" : message.stopReason === "error" || message.stopReason === "aborted" ? "failed" : "searching",
        wire: {
          type: "web_search_call", id: blockId, provider: "google",
          googleParts: [...googleParts],
          action: { type: "search", query: Array.from(queries).join("\n"), sources: Array.from(sources.values()) },
          ...(entryPoint ? { searchEntryPoint: entryPoint } : {}),
        },
      };
      const citations = new Map((message.hostedSearchCitations ?? []).map(source => [source.url, source]));
      for (const source of sources.values()) citations.set(source.url, source);
      return { ...message, content: [...message.content, block], hostedSearchCitations: Array.from(citations.values()) };
    };
    const requestOptions: StreamOptions = {
      ...options,
      onPayload: async (payload, requestModel) => {
        const current = replay.payload(payload);
        const params = record(current);
        if (!params) return (await options?.onPayload?.(current, requestModel)) ?? current;
        const config = { ...record(params.config) };
        // Omit leaves the level to the endpoint, but thought parts still need to be requested.
        if (model.reasoning && isThinkingOmitted(model)) {
          if (supportsGoogleThinkingConfig(model)) config.thinkingConfig = { includeThoughts: true };
          else delete config.thinkingConfig;
        } else if (thinkingConfig) {
          config.thinkingConfig = thinkingConfig;
        }
        if (nativeSearch) {
          const tools = Array.isArray(config.tools) ? config.tools : [];
          if (!tools.some(tool => record(tool)?.googleSearch !== undefined)) {
            config.tools = [...tools, { googleSearch: {} }];
          }
          if (tools.some(tool => Array.isArray(record(tool)?.functionDeclarations))) {
            config.toolConfig = { ...record(config.toolConfig), includeServerSideToolInvocations: true };
          }
        }
        const prepared = { ...params, config };
        return (await options?.onPayload?.(prepared, requestModel)) ?? prepared;
      },
      onProviderStreamEvent: async (event, requestModel) => {
        observe(event);
        if (lastMessage && revision !== publishedRevision) {
          publishedRevision = revision;
          const partial = decorate(lastMessage);
          output.push({ type: "hosted_search_update", contentIndex: partial.content.length - 1, partial });
        }
        await options?.onProviderStreamEvent?.(event, requestModel);
      },
    };
    void (async () => {
      try {
        for await (const event of start(replay.context, requestOptions)) {
          const raw = "partial" in event ? event.partial : event.type === "done" ? event.message : event.error;
          lastMessage = raw;
          const message = decorate(raw);
          if (revision !== publishedRevision) {
            publishedRevision = revision;
            output.push({ type: "hosted_search_update", contentIndex: message.content.length - 1, partial: message });
          }
          if ("partial" in event) output.push({ ...event, partial: message });
          else if (event.type === "done") output.push({ ...event, message });
          else output.push({ ...event, error: message });
        }
        output.end();
      } catch (error) {
        const reason = options?.signal?.aborted ? "aborted" : "error";
        const failed: AssistantMessage = decorate({
          role: "assistant", api: model.api, provider: model.provider, model: model.id, content: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          ...lastMessage,
          stopReason: reason, timestamp: Date.now(), errorMessage: error instanceof Error ? error.message : String(error),
        });
        output.push({ type: "error", reason, error: failed });
        output.end(failed);
      }
    })();
    return output;
  }
  return {
    ...adapter,
    stream(model, context, options) {
      if (model.api !== "google-generative-ai") return adapter.stream(model, context, options);
      const effective = googleThinkingModel(model);
      return wrap(effective, context, options, (nextContext, next) => adapter.stream(googleAdapterModel(effective), nextContext, next));
    },
    streamSimple(model, context, options) {
      if (model.api !== "google-generative-ai") return adapter.streamSimple(model, context, options);
      const effective = googleThinkingModel(model);
      const adapterModel = googleAdapterModel(effective);
      return wrap(effective, context, options,
        (nextContext, next) => adapter.streamSimple(adapterModel, nextContext, { ...options, ...next }),
        simpleGoogleThinkingConfig(effective, options?.reasoning));
    },
  };
}
