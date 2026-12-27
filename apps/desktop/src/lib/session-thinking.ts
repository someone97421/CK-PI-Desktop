/** Canonical ladder; keep in lockstep with `@pi-desktop/shared` THINKING_LEVELS. */
const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

type ThinkingLevel = (typeof THINKING_LEVELS)[number];
type SessionThinkingLevel = ThinkingLevel | "omit";

export type SessionThinkingSnapshot = {
  providerId?: string;
  modelId?: string;
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  supportedThinkingLevels?: ThinkingLevel[];
};

export type OptimisticSessionConfiguration = {
  providerId?: string;
  modelId?: string;
  thinkingLevel?: SessionThinkingLevel;
  mode?: unknown;
  permissionMode?: unknown;
  fastMode?: boolean;
};

export type ThinkingProviderLike = {
  id?: string;
  supportsReasoning?: boolean;
  supportedThinkingLevels?: readonly ThinkingLevel[];
};

export function providerThinkingLevels(
  provider?: ThinkingProviderLike | null,
): ThinkingLevel[] {
  const declared = new Set(provider?.supportedThinkingLevels);
  return THINKING_LEVELS.filter((level) =>
    declared.has(level) && (provider?.supportsReasoning || level === "off"),
  );
}

/** 已绑定会话的有效能力优先；缺失或降级的快照沿用模型目录。 */
export function resolveComposerThinkingProvider<T extends ThinkingProviderLike>({
  provider,
  modelId,
  activeSession,
  catalogThinkingProvider,
}: {
  provider?: T | null;
  modelId?: string;
  activeSession?: SessionThinkingSnapshot | null;
  catalogThinkingProvider?: T | null;
}): T | null | undefined {
  const session = activeSession;
  const sessionThinkingProvider =
    provider &&
    session &&
    session.providerId === provider.id &&
    session.modelId === modelId &&
    typeof session.supportsReasoning === "boolean"
      ? {
          ...provider,
          supportsReasoning: session.supportsReasoning,
          supportedThinkingLevels: session.supportedThinkingLevels,
        }
      : null;
  return sessionThinkingProvider?.supportsReasoning &&
    providerThinkingLevels(sessionThinkingProvider).length > 0
    ? sessionThinkingProvider
    : catalogThinkingProvider;
}

/**
 * Optimistic next-turn pins must not keep capability fields computed for a
 * different (or unpinned) provider/model. Composer then falls back to the
 * catalog until `session.configure` returns a re-enriched snapshot.
 */
export function applyOptimisticSessionConfiguration<T extends SessionThinkingSnapshot>(
  session: T,
  config: OptimisticSessionConfiguration,
): T {
  const providerChanged =
    config.providerId !== undefined && config.providerId !== session.providerId;
  const modelChanged =
    config.modelId !== undefined && config.modelId !== session.modelId;
  const next = { ...session, ...config };
  if (!providerChanged && !modelChanged) return next;
  delete next.supportsReasoning;
  delete next.supportsVision;
  delete next.supportedThinkingLevels;
  return next;
}
