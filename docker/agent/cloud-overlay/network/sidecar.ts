// 并入 node-proxy.ts。按模型调用链选池，避免改变其他并发任务的全局代理。
import { AsyncLocalStorage } from "node:async_hooks";
import type { Models } from "@earendil-works/pi-ai";
import { normalizeNetworkProxy } from "@pi-desktop/shared";

const modelScope = new AsyncLocalStorage<boolean>();
let modelPool: CustomProxyDispatchers | undefined;
let modelSettings: NetworkProxySettings;
let defaultSettings: NetworkProxySettings | undefined;

export function cloudModels<T extends Models>(models: T): T {
  for (const key of ["stream", "streamSimple", "complete", "completeSimple", "generateImages", "classify"] as const) {
    const operation = models[key];
    Object.defineProperty(models, key, { configurable: true, writable: true,
      value: (...args: unknown[]) => modelScope.run(true, () => Reflect.apply(operation, models, args)),
    });
  }
  return models;
}

export function modelDispatcher(): Dispatcher {
  return modelPool?.dispatcher ?? getGlobalDispatcher();
}

function switchModel(settings: NetworkProxySettings) {
  const previous = modelPool;
  if (settings.mode === "custom") {
    const built = createCustomProxyDispatchers(settings);
    if (!built) throw new Error("模型线路无效");
    modelPool = built;
  } else {
    const direct = new Agent();
    modelPool = { dispatcher: direct, direct, route: "direct" };
  }
  modelSettings = settings;
  if (previous) {
    closeDispatcher(previous.dispatcher);
    if (previous.direct !== previous.dispatcher) closeDispatcher(previous.direct);
  }
}

const scopedFetch: typeof undiciFetch = (input, init) => modelScope.getStore()
  ? undiciFetch(input, { ...init, dispatcher: modelDispatcher() })
  : undiciFetch(input, init);

export function configureCloudProxy(input: NetworkProxySettings & { model?: NetworkProxySettings }) {
  const next = normalizeNetworkProxy(input);
  const model = normalizeNetworkProxy(input.model ?? next);
  if (!modelPool || modelSettings.url !== model.url) switchModel(model);
  if (!defaultSettings || defaultSettings.url !== next.url) {
    applyNodeNetworkProxy(next);
    defaultSettings = next;
  }
}
