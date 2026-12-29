import React from "react";
import ReactDOM from "react-dom/client";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog, resolveLocale } from "@pi-desktop/i18n";
import { remoteEn, remoteZh } from "./locales/remote";
import { MAC_TRAFFIC_LIGHT_EDGE_DIP } from "@pi-desktop/shared";
import { installScrollbarReveal } from "./lib/scrollbar-reveal";
import { initializeWebPreloadBridge } from "./lib/web-preload-bridge";
import { detachedTarget, detachRemoteWindow } from "./lib/remote-window";
import "./styles/globals.css";
import { installDevReactMeasureGuard } from "./lib/dev-react-measure-guard";

if (import.meta.env.DEV) installDevReactMeasureGuard();

const query = new URLSearchParams(window.location.search);
const canvas = location.protocol === "pi-theme-canvas:" && query.get("themeCanvas") === "1" && window.parent !== window;
const preview = canvas || query.get("themePreview") === "1";
async function bootRenderer() {
  if (!preview) await initializeWebPreloadBridge();
  const rendererSurface = preview ? null : query.get("surface");
  if (rendererSurface) document.documentElement.dataset.surface = rendererSurface;
  const rootEl = document.getElementById("root");
  if (!rootEl) throw new Error("root element missing");
  if (rendererSurface === "computer-cursor") {
    await import("./features/computer-use/ComputerCursor");
    return;
  }
  const web = document.documentElement.dataset.webRemote === "true";
  const target = web ? detachedTarget() : undefined;
  const language = preview ? null : await import("./lib/app-language");
  if (web && !target) {
    const { createRefreshCoordinator } = await import("./lib/refresh-coordinator");
    const refresh = createRefreshCoordinator(async () => {
      const [{ useAppStore }, { api }, { refreshRemoteSessionState }] = await Promise.all([
        import("./stores/app-store"), import("./lib/api"), import("./lib/remote-session-refresh"),
      ]);
      await refreshRemoteSessionState(useAppStore, api);
    });
    window.addEventListener("pi-desktop:remote-reconnected", () => { void refresh().catch(console.error); });
  } else if (!rendererSurface && !preview) {
    const { publishRecorderSettings } = await import("./features/chat/composer/voice-capture");
    const { installGlobalVoice } = await import("./features/chat/composer/voice-global");
    installGlobalVoice();
    publishRecorderSettings();
  }
  document.documentElement.dataset.theme = "dark";
  document.documentElement.dataset.platform = preview ? "win32" : window.piDesktop?.platform ?? "darwin";
  if (document.documentElement.dataset.platform === "darwin") {
    document.documentElement.style.setProperty("--ds-traffic-light-edge", `${MAC_TRAFFIC_LIGHT_EDGE_DIP}px`);
  }
  if (!preview) installScrollbarReveal(document);

  const locale = language ? resolveLocale(language.resolveOsLocale()) : "en";
  const resources = Object.fromEntries(
    Object.entries(catalogs).map(([lng, catalog]) => [
      lng,
      { remote: lng === "zh-CN" ? remoteZh : remoteEn, translation: flattenCatalog(catalog as unknown as Record<string, unknown>) },
    ]),
  );
  await i18n.use(initReactI18next).init({
    lng: locale,
    fallbackLng: "en",
    resources,
    interpolation: { escapeValue: false },
  });
  if (preview) {
    document.documentElement.lang = "en";
    if (canvas) return (await import("./theme-preview/live-frame")).installLiveFrame(rootEl);
    return (await import("./theme-preview/install")).installPreview(rootEl);
  }
  language?.initLanguageSync();

  try {
    let content: React.ReactNode;
    if (target?.kind === "browser") {
      const { RemoteBrowser } = await import("./components/workpanel/RemoteBrowser");
      document.title = locale === "zh-CN" ? "远程浏览器" : "Remote browser";
      content = <RemoteBrowser sessionId={target.sessionId} tabId={target.tabId} />;
    } else if (rendererSurface === "plugin-launcher") {
      const { PluginLauncher } = await import("./components/PluginLauncher");
      content = <PluginLauncher />;
    } else {
      if (!target) {
        const { default: App } = await import("./App");
        content = <App />;
      }
      if (web) {
        const { RemotePanels } = await import("./components/remote/RemotePanels");
        content = <>{content}<RemotePanels standalone={target?.request}
          onDetach={(mode, request) => detachRemoteWindow(mode, { kind: "panel", request })} /></>;
      }
    }
    ReactDOM.createRoot(rootEl).render(<React.StrictMode>{content}</React.StrictMode>);
  } catch (error) {
    const crashCatalog = catalogs[resolveLocale(i18n.resolvedLanguage ?? i18n.language ?? locale)];
    const panel = document.createElement("div");
    panel.style.cssText = "padding:24px;font:14px/1.4 -apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;background:#181818;color:#fff;height:100%";
    const heading = document.createElement("h1");
    heading.style.cssText = "margin:0 0 8px;font-size:16px";
    heading.textContent = crashCatalog.app.uiCrashed;
    const detail = document.createElement("pre");
    detail.style.cssText = "white-space:pre-wrap;color:#fca5a5";
    detail.textContent = String(error);
    panel.append(heading, detail);
    rootEl.replaceChildren(panel);
  }
}

declare global {
  interface Window { themePreviewReady?: Promise<void> }
}
const startup = bootRenderer();
if (preview) window.themePreviewReady = startup;
void startup.catch((error: unknown) => {
  const root = document.getElementById("root");
  if (root) root.textContent = error instanceof Error ? error.message : String(error);
  console.error(error);
});
