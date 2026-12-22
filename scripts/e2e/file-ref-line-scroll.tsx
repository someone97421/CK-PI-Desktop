import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider, initReactI18next } from "react-i18next";
import {
  IPC,
  type FsChatRefResolveResult,
  type FsReadResult,
  type PluginSummary,
  type PluginViewMeta,
  type Result,
  type SessionSummary,
} from "@pi-desktop/shared";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { Markdown } from "../../apps/desktop/src/components/Markdown";
import { FilesTab } from "../../apps/desktop/src/components/workpanel/FilesTab";
import { LinkifiedText, FileRefChip } from "../../apps/desktop/src/features/chat/transcript/shared";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { FILE_MANAGER_LOCATION_PREFIX } from "../../apps/desktop/src/lib/file-manager-location";
import { useOpenChatFileRef } from "../../apps/desktop/src/hooks/use-preview-target";

function AttachmentFixture() {
  const open = useOpenChatFileRef();
  return <FileRefChip name="attachment.txt" path={`attachments/${"a".repeat(64)}`} mimeType="text/plain" onOpen={open} />;
}

const targetPath = "src/ProductCatalogService.java";
const windowsScratch = String.raw`C:\Users\Alice\.pi-desktop\scratch\fixture-session\report.md`;
const targetLine = 311;
const workspace = { path: "/workspace", name: "Fixture" };
const session: SessionSummary = {
  id: "fixture-session", title: "Fixture", projectPath: workspace.path, messageCount: 0,
  mode: "agent", thinkingLevel: "off", permissionMode: "inherit",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
};
const content = Array.from({ length: 360 }, (_, index) => `// line ${index + 1}`).join("\n");
const readPaths: string[] = [];
const pluginEnableCalls: string[] = [];
const browserView: PluginViewMeta = {
  pluginId: "pi.browser", viewId: "browser", ref: "pi.browser/browser", title: "Browser",
  pluginName: "Browser", order: 10, placement: "workPanel", scope: "global",
};
const managerView: PluginViewMeta = {
  pluginId: "pi.file-manager", viewId: "manager", ref: "pi.file-manager/manager", title: "File Manager",
  pluginName: "File Manager", order: 40, placement: "workPanel", scope: "global",
};
let plugin: PluginSummary = {
  id: managerView.pluginId, name: managerView.pluginName, source: "builtin", version: "0.14.0-pi.2",
  bundled: true, enabled: false, status: "disabled", permissions: ["ui.view", "fs.read"],
  scope: { mode: "global", projects: [] },
};
let pauseResolve: (() => void) | undefined;

async function fixtureResponse(channel: string, arg: unknown): Promise<unknown> {
  const input = arg as Record<string, unknown> | undefined;
  if (channel === IPC.invoke.fsResolveRef) {
    const ref = String(input?.ref ?? "");
    if (ref === "late.java") await new Promise<void>((resolve) => { pauseResolve = resolve; });
    const attachment = ref.startsWith("attachments/");
    const scratch = ref.startsWith("/scratch/");
    const absolute = ref.startsWith("/");
    const root = attachment ? "attachments" : scratch ? "scratch" : absolute ? "external" : "workspace";
    const absolutePath = absolute ? ref : attachment ? `/scratch/${ref}` : `${workspace.path}/${ref}`;
    return { match: { root, relativePath: absolute ? ref.slice(ref.lastIndexOf("/") + 1) : ref,
      absolutePath, matchedBy: absolute ? "exact-absolute" : "exact-relative", sessionScratch: scratch,
      ...(root === "workspace" ? { projectRoot: { ...workspace, primary: true } } : {}) } } satisfies FsChatRefResolveResult;
  }
  if (channel === IPC.invoke.pluginViews) {
    return plugin.enabled && plugin.permissions.includes("ui.view") ? [browserView, managerView] : [browserView];
  }
  if (channel === IPC.invoke.pluginList) return { plugins: [plugin] };
  if (channel === IPC.invoke.pluginEnable) {
    pluginEnableCalls.push(String(arg));
    plugin = { ...plugin, enabled: true, status: "ready" };
    return;
  }
  if (channel === IPC.invoke.fsList) return { entries: [] };
  if (channel === IPC.invoke.fsRead) {
    readPaths.push(String(input?.path));
    return { kind: "text", content, size: content.length } satisfies FsReadResult;
  }
  throw new Error(`Unexpected file viewer IPC: ${channel}`);
}

window.piDesktop = {
  platform: "darwin", channels: IPC, on: () => () => {},
  async invoke<T>(channel: string, ...args: unknown[]): Promise<Result<T>> {
    // As with the preload bridge, the caller supplies the response type for this channel.
    return { ok: true, data: (await fixtureResponse(channel, args[0])) as T };
  },
};
useAppStore.setState({ workspace, sessions: [session], activeSessionId: session.id,
  pluginViews: [browserView], workPanelOpen: false, workPanelTabs: [], activeWorkPanelTabId: null, workPanelFileRequest: null });

const i18n = createInstance();
void i18n.use(initReactI18next).init({ lng: "en", fallbackLng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } }, interpolation: { escapeValue: false } })
.then(() => {
  const root = createRoot(document.getElementById("root")!);
  flushSync(() => root.render(<I18nextProvider i18n={i18n}>
    <div className="fixture-chat"><LinkifiedText text={`Review ${targetPath}:${targetLine}-320.`} /></div>
    <div className="fixture-attachment"><AttachmentFixture /></div>
    <div className="fixture-markdown"><Markdown renderDiagrams={false} source={[
      "[核查报告.md](核查报告.md)", "[FilesTab.tsx](src/FilesTab.tsx:125:8)",
      "[scratch](/scratch/run.java:25)", "[worktree](/worktree/branch.java:33)",
      "[late](late.java:10)", `[page](page.html) [Windows report](${windowsScratch}:12:3)`,
    ].join("\n\n")} /></div>
    <FilesTab />
  </I18nextProvider>));
  window.fileRefLineScrollProbe = async () => {
    const until = async (predicate: () => boolean, label: string) => {
      for (let frame = 0; frame < 240; frame++) {
        if (predicate()) return;
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      }
      throw new Error(`${label}: ${JSON.stringify(useAppStore.getState().workPanelTabs)}`);
    };
    const tab = () => useAppStore.getState().workPanelTabs.find((entry) => entry.kind === "plugin" && entry.resource === "pi.file-manager/manager");
    const location = () => tab()?.location ?? "";
    const decode = () => JSON.parse(decodeURIComponent(location().slice(FILE_MANAGER_LOCATION_PREFIX.length)));
    const links = document.querySelectorAll<HTMLAnchorElement>(".fixture-markdown a");
    links[0].click();
    await until(() => location() === "/workspace/核查报告.md", "plain Markdown did not start File Manager");
    const chatChip = ".fixture-chat .chat-file-chip";
    await until(() => Boolean(document.querySelector(chatChip)), "verified reference did not render");
    const chip = document.querySelector<HTMLButtonElement>(chatChip)!;
    chip.click();
    await until(() => location().startsWith(FILE_MANAGER_LOCATION_PREFIX), "positioned chip did not open File Manager");
    const positioned = decode();
    chip.click();
    await until(() => decode().requestId !== positioned.requestId, "repeat click did not create a new request");
    const repeated = decode();
    links[1].click();
    await until(() => decode().path === "/workspace/src/FilesTab.tsx", "filename-only label lost its href position");
    const markdown = decode();
    links[2].click();
    await until(() => decode().path === "/scratch/run.java", "scratch file did not open File Manager");
    const scratch = decode();
    links[6].click();
    await until(() => decode().path === windowsScratch, "Windows Markdown lost its scratch directory separator");
    const windows = decode();
    links[3].click();
    await until(() => decode().path === "/worktree/branch.java", "worktree path changed");
    const worktree = decode();
    document.querySelector<HTMLButtonElement>(".fixture-attachment .chat-file-chip")!.click();
    await until(() => decode().mimeType === "text/plain", "attachment MIME lost");
    const attachment = decode();
    links[5].click();
    await until(() => useAppStore.getState().workPanelTabs.some((entry) => entry.resource === "pi.browser/browser" && entry.location === "/workspace/page.html"), "HTML browser route changed");

    links[4].click();
    await until(() => Boolean(pauseResolve), "delayed cross-component resolution did not start");
    const oldRequest = decode().requestId;
    chip.click();
    await until(() => decode().requestId !== oldRequest, "newer cross-component click did not open");
    const latestRequest = decode().requestId;
    pauseResolve!();
    pauseResolve = undefined;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const latestClickWon = decode().requestId === latestRequest;
    const readsBeforeFallback = [...readPaths];

    // Restore the existing host path for an installed plugin without v1 support.
    plugin.version = "0.14.0-pi.1";
    chip.click();
    await until(() => Boolean(document.querySelector('[data-line="311"]')) && readPaths.length > 0, "legacy fallback did not load");
    const viewer = document.querySelector<HTMLElement>(".file-viewer-body")!;
    await until(() => viewer.scrollTop > 0, "legacy fallback did not scroll");
    const lineRect = viewer.querySelector<HTMLElement>('[data-line="311"]')!.getBoundingClientRect();
    const viewerRect = viewer.getBoundingClientRect();
    const legacy = { request: useAppStore.getState().workPanelFileRequest,
      targetLineVisible: lineRect.top >= viewerRect.top && lineRect.bottom <= viewerRect.bottom };

    // Denied grants never get restored by an explicit file click.
    plugin.version = "0.14.0-pi.2";
    plugin.permissions = ["fs.read"];
    const priorReads = readPaths.length;
    links[1].click();
    await until(() => readPaths.length > priorReads, "missing-grant fallback did not complete");
    const denied = { permissions: [...plugin.permissions], enableCalls: [...pluginEnableCalls] };
    plugin.permissions = ["ui.view", "fs.read"];

    // A result from a previous session cannot open a file in the new session.
    links[4].click();
    await until(() => Boolean(pauseResolve), "delayed resolution did not start");
    const beforeSessionSwitch = JSON.stringify(useAppStore.getState().workPanelTabs);
    flushSync(() => useAppStore.setState({ activeSessionId: "next-session" }));
    pauseResolve!();
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const staleIgnored = beforeSessionSwitch === JSON.stringify(useAppStore.getState().workPanelTabs);
    return { positioned, repeated, markdown, scratch, windows, worktree, attachment, readsBeforeFallback, legacy, denied, staleIgnored,
      latestClickWon, pluginEnableCalls, readPaths };
  };
}).catch(console.error);

declare global {
  interface Window {
    fileRefLineScrollProbe: () => Promise<Record<string, unknown>>;
  }
}
