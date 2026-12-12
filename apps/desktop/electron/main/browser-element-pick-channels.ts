import { randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import {
  IPC,
  type BrowserElementAttachment,
  type BrowserElementAttachmentRequest,
  type BrowserElementAttachmentResult,
} from "@pi-desktop/shared";
import { BROWSER_PLUGIN_ID } from "./browser-host";
import { formatPickedElement, type ElementPickResult } from "./browser-element-picker";

export const BROWSER_PICK_ELEMENT_CHANNEL = "browser.pickElement";
export const BROWSER_CANCEL_ELEMENT_PICK_CHANNEL = "browser.cancelElementPick";
const COMPOSER_ANSWER_TIMEOUT_MS = 10_000;

export type BrowserElementPickHost = {
  pickElement(sessionId?: string, tabId?: string): Promise<ElementPickResult>;
  cancelElementPick(): void;
  getContext(): { sessionId?: string; tabId?: string };
};

type BrowserElementPickOutcome = { status: "added" } | { status: "cancelled" };

/** Same rule as the chrome's other `browser.*` calls: both ids, or neither. */
function chromeContext(payload: unknown): { sessionId?: string; tabId?: string } {
  const { sessionId, tabId } = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
  return typeof sessionId === "string" && typeof tabId === "string" ? { sessionId, tabId } : {};
}

function failure(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

export type BrowserElementPickChannelDeps = {
  host: () => BrowserElementPickHost;
  canUseBrowser: () => boolean;
  publish: (attachment: BrowserElementAttachment, signal: AbortSignal) => Promise<BrowserElementAttachmentResult>;
};

export function createBrowserElementPickChannels({ host, canUseBrowser, publish }: BrowserElementPickChannelDeps) {
  let pendingPick: AbortController | undefined;
  let delivery: Promise<BrowserElementAttachmentResult> | undefined;

  const pickAndAdd = async (payload: unknown): Promise<BrowserElementPickOutcome> => {
    if (!canUseBrowser()) throw failure("PERMISSION_DENIED", "The Browser plugin lacks the browser.cdp permission.");
    const browser = host();
    const context = chromeContext(payload);
    const origin = context.sessionId ? context : browser.getContext();
    pendingPick?.abort();
    const pending = new AbortController();
    pendingPick = pending;
    try {
      const result = await browser.pickElement(context.sessionId, context.tabId);
      if (pending.signal.aborted || result.status === "cancelled") return { status: "cancelled" };
      if (delivery) await delivery.catch(() => undefined);
      if (pending.signal.aborted) return { status: "cancelled" };
      const { sessionId, tabId } = browser.getContext();
      if (!sessionId || origin.sessionId !== sessionId || origin.tabId !== tabId) {
        throw failure("UNAVAILABLE", "The Browser page no longer belongs to this conversation. Pick the element again.");
      }
      delivery = publish({ sessionId, markup: formatPickedElement(result.element) }, pending.signal);
      try {
        const status = await delivery;
        if (status === "added" || status === "cancelled") return { status };
        if (status === "unavailable") throw failure("UNAVAILABLE", "The chat input is no longer available for this element.");
        throw failure("ATTACHMENT_FAILED", "The picked element could not be saved to the chat input.");
      } finally {
        delivery = undefined;
      }
    } finally {
      if (pendingPick === pending) pendingPick = undefined;
    }
  };

  return {
    /** Host-owned picker channels; no markup crosses the plugin bridge. */
    invoke(pluginId: string, channel: string, payload: unknown): Promise<unknown> | undefined {
      if (pluginId !== BROWSER_PLUGIN_ID) return undefined;
      switch (channel) {
        case BROWSER_PICK_ELEMENT_CHANNEL:
          return pickAndAdd(payload);
        case BROWSER_CANCEL_ELEMENT_PICK_CHANNEL:
          pendingPick?.abort();
          host().cancelElementPick();
          return Promise.resolve({ ok: true });
        default:
          return undefined;
      }
    },
  };
}

export async function publishBrowserElementAttachment(
  contents: WebContents | undefined,
  attachment: BrowserElementAttachment,
  signal: AbortSignal,
): Promise<BrowserElementAttachmentResult> {
  if (signal.aborted) return "cancelled";
  if (!contents || contents.isDestroyed()) return "unavailable";
  const frame = contents.mainFrame;
  const ipc = frame.ipc;
  const resultChannel = IPC.invoke.composerBrowserElementResult;
  const eventChannel = IPC.event.composerBrowserElement;
  const requestId = randomUUID();
  const request: BrowserElementAttachmentRequest = {
    ...attachment, kind: "attach", requestId, expiresAt: Date.now() + COMPOSER_ANSWER_TIMEOUT_MS,
  };
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ipc.removeHandler(resultChannel);
      signal.removeEventListener("abort", onAbort);
      contents.removeListener("destroyed", onGone);
      contents.removeListener("render-process-gone", onGone);
      contents.removeListener("did-start-navigation", onNavigation);
    };
    const cancelRenderer = () => {
      try { frame.send(eventChannel, { kind: "cancel", requestId }); } catch { /* frame gone */ }
    };
    // The renderer chooses between cancellation and a commit that already happened.
    const onAbort = () => cancelRenderer();
    const onGone = () => { cleanup(); cancelRenderer(); resolve("unavailable"); };
    const onNavigation = ({ isMainFrame, isSameDocument }: { isMainFrame: boolean; isSameDocument: boolean }) => {
      if (isMainFrame && !isSameDocument) onGone();
    };
    ipc.handle(resultChannel, (_event, id: unknown, result: unknown) => {
      if (id !== requestId || (result !== "added" && result !== "cancelled" && result !== "unavailable" && result !== "failed")) return;
      cleanup();
      resolve(result);
    });
    const timer = setTimeout(() => {
      cleanup();
      if (signal.aborted) { resolve("cancelled"); return; }
      cancelRenderer();
      reject(failure("COMPOSER_TIMEOUT", "The chat input did not confirm the attachment. Pick the element again."));
    }, COMPOSER_ANSWER_TIMEOUT_MS);
    signal.addEventListener("abort", onAbort, { once: true });
    contents.once("destroyed", onGone);
    contents.once("render-process-gone", onGone);
    contents.on("did-start-navigation", onNavigation);
    try {
      contents.focus();
      frame.send(eventChannel, request);
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
