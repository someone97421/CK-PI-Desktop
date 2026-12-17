import type { AppSettings, ModelBinding, ProviderPublic } from "@pi-desktop/shared";

function acceptsMedia(provider: ProviderPublic, model: ModelBinding, media: "audio" | "video") {
  return provider.enabled && (provider.hasSecret || provider.authKind === "none") &&
    (media === "audio" ? model.supportsAudio && provider.audioInputModelIds?.includes(model.id)
      : model.supportsVideo && provider.videoInputModelIds?.includes(model.id));
}

export function enhancementModels(providers: ProviderPublic[], media: "audio" | "video") {
  return providers.flatMap(provider => provider.models
    .filter(model => acceptsMedia(provider, model, media))
    .map(model => ({ provider, model })));
}

function audioTarget(provider: ProviderPublic, model: ModelBinding) {
  const uploadsRecording = provider.apiStyle === "google_generative_ai"
    ? model.videoTransport === "url"
    : provider.apiStyle === "responses" && model.audioTransport === "url";
  return { provider, model, uploadsRecording };
}

export function recordingTarget(
  provider: ProviderPublic | undefined, model: ModelBinding | undefined,
  providers: ProviderPublic[], enhancement: AppSettings["audioEnhancement"],
) {
  if (provider && model && acceptsMedia(provider, model, "audio")) return audioTarget(provider, model);
  if (!enhancement?.enabled) return;
  const target = providers.find(p => p.id === enhancement.providerId);
  const binding = target?.models.find(m => m.id === enhancement.modelId);
  if (target && binding && acceptsMedia(target, binding, "audio")) return audioTarget(target, binding);
}
