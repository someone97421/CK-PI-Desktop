/** Default automatic provider retry count. */
export const PROVIDER_RETRY_MAX_RETRIES = 10;

export function isProviderRetryCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function readProviderRetryCount(settings: unknown): number {
  if (settings && typeof settings === "object") {
    const { providerRetryCount, infiniteProviderRetry } = settings as {
      providerRetryCount?: unknown;
      infiniteProviderRetry?: unknown;
    };
    if (isProviderRetryCount(providerRetryCount)) return providerRetryCount;
    if (infiniteProviderRetry === true) return 0;
  }
  return PROVIDER_RETRY_MAX_RETRIES;
}
