import { API_STYLES, matchNamedPreset, normalizeApiStyle, OAUTH_AUTH_KIND, type CatalogApiStyle, type ModelBinding, type ProviderPublic } from "@pi-desktop/shared";

/** 副本只用来源 ID 读取一次密钥，保存时始终新建独立服务。 */
export type ProviderCopyDraft = {
  name: string;
  baseUrl: string;
  authKind: string;
  keySourceId?: string;
  headers?: Record<string, string>;
  apiStyle: CatalogApiStyle;
  models: ModelBinding[];
};

export function copyProviderConfiguration(provider: ProviderPublic, name: string): ProviderCopyDraft {
  if (provider.authKind === OAUTH_AUTH_KIND) throw new Error("Vendor accounts cannot be copied as API-key services");
  return {
    name,
    baseUrl: provider.baseUrl ?? "",
    authKind: provider.authKind,
    ...(provider.hasSecret && provider.authKind !== "none" ? { keySourceId: provider.id } : {}),
    ...(provider.headers ? { headers: { ...provider.headers } } : {}),
    apiStyle: API_STYLES.some((style) => style === provider.apiStyle)
      ? normalizeApiStyle(provider.apiStyle)
      : matchNamedPreset({ vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, apiStyle: provider.apiStyle })?.apiStyle
        ?? normalizeApiStyle(provider.apiStyle),
    // Explicit fields also keep unknown nested metadata out of the draft.
    models: provider.models.map((model) => ({
      id: model.id,
      ...(model.alias !== undefined ? { alias: model.alias } : {}),
      contextWindow: model.contextWindow,
      // Provenance travels with the value, so a copied catalog window keeps
      // following models.dev and a copied override stays the user's.
      ...(model.contextWindowSource !== undefined
        ? { contextWindowSource: model.contextWindowSource }
        : {}),
      ...(model.contextWindowPercent != null ? { contextWindowPercent: model.contextWindowPercent } : {}),
      maxTokens: model.maxTokens,
      ...(model.maxTokensSource !== undefined
        ? { maxTokensSource: model.maxTokensSource }
        : {}),
      thinkingLevels: [...model.thinkingLevels],
      defaultThinkingLevel: model.defaultThinkingLevel,
      ...(model.thinkingProtocol !== undefined
        ? { thinkingProtocol: model.thinkingProtocol }
        : {}),
      ...(model.supportsReasoningEffort !== undefined
        ? { supportsReasoningEffort: model.supportsReasoningEffort } : {}),
      ...(model.supportsImages !== undefined ? { supportsImages: model.supportsImages } : {}),
      ...(model.supportsDocuments !== undefined ? { supportsDocuments: model.supportsDocuments } : {}),
      ...(model.supportsAudio !== undefined ? { supportsAudio: model.supportsAudio } : {}),
      ...(model.supportsVideo !== undefined ? { supportsVideo: model.supportsVideo } : {}),
      ...(model.responsesTransport !== undefined ? { responsesTransport: model.responsesTransport } : {}),
      ...(model.responsesWsIdleMinutes !== undefined ? { responsesWsIdleMinutes: model.responsesWsIdleMinutes } : {}),
      ...(model.imageTransport !== undefined ? { imageTransport: model.imageTransport } : {}),
      ...(model.audioTransport !== undefined ? { audioTransport: model.audioTransport } : {}),
      ...(model.videoTransport === "base64" || model.videoTransport === "url" ? { videoTransport: model.videoTransport } : {}),
      ...(model.maxInlineAudioMB !== undefined ? { maxInlineAudioMB: model.maxInlineAudioMB } : {}),
      ...(model.maxInlineVideoMB !== undefined ? { maxInlineVideoMB: model.maxInlineVideoMB } : {}),
      ...(model.availableForSubagents !== undefined ? { availableForSubagents: model.availableForSubagents } : {}),
      ...(model.nativeWebSearch !== undefined ? { nativeWebSearch: model.nativeWebSearch } : {}),
      ...(model.fastModeAllowed !== undefined ? { fastModeAllowed: model.fastModeAllowed } : {}),
      ...(model.allowEmptyThinkingSignature !== undefined
        ? { allowEmptyThinkingSignature: model.allowEmptyThinkingSignature }
        : {}),
    })),
  };
}
