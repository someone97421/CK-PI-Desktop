import type { AppSettings, ModelBinding, ProviderPublic } from "@pi-desktop/shared";

function acceptsVoice(provider: ProviderPublic, model: ModelBinding) {
  return provider.enabled && (provider.hasSecret || provider.authKind === "none") &&
    model.supportsAudio && provider.voiceInputModelIds?.includes(model.id);
}

export function enhancementModels(providers: ProviderPublic[]) {
  return providers.flatMap(provider => provider.models
    .filter(model => acceptsVoice(provider, model))
    .map(model => ({ provider, model })));
}

export function recordingTarget(
  provider: ProviderPublic | undefined, model: ModelBinding | undefined,
  providers: ProviderPublic[], enhancement: AppSettings["audioEnhancement"],
) {
  if (provider && model && acceptsVoice(provider, model)) return { provider, model };
  if (!enhancement?.enabled) return;
  const target = providers.find(p => p.id === enhancement.providerId);
  const binding = target?.models.find(m => m.id === enhancement.modelId);
  if (target && binding && acceptsVoice(target, binding)) return { provider: target, model: binding };
}
