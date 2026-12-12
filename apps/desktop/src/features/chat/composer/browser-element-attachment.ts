import {
  IPC,
  parseBrowserElementAttachment,
  type BrowserElementAttachmentRequest,
  type BrowserElementAttachmentResult,
} from "@pi-desktop/shared";

export function onComposerBrowserElement(
  listener: (request: BrowserElementAttachmentRequest, signal: AbortSignal) => Promise<BrowserElementAttachmentResult>,
): () => void {
  const bridge = window.piDesktop;
  if (!bridge) return () => {};
  let pending: { requestId: string; controller: AbortController } | undefined;
  const answer = (requestId: string, result: BrowserElementAttachmentResult) => {
    // Main may have already cancelled or stopped waiting for this request.
    void bridge.invoke(IPC.invoke.composerBrowserElementResult, requestId, result).catch(() => undefined);
  };
  const off = bridge.on(IPC.event.composerBrowserElement, (payload) => {
    if (!payload || typeof payload !== "object") return;
    const { kind, requestId, expiresAt } = payload as Record<string, unknown>;
    if (typeof requestId !== "string") return;
    if (kind === "cancel") {
      if (pending?.requestId === requestId) {
        const { controller } = pending;
        pending = undefined;
        controller.abort();
        answer(requestId, "cancelled");
      }
      return;
    }
    if (kind !== "attach") return;
    const attachment = parseBrowserElementAttachment(payload);
    if (!attachment || typeof expiresAt !== "number" || !Number.isFinite(expiresAt)) {
      answer(requestId, "failed");
      return;
    }
    pending?.controller.abort();
    const request = { requestId, controller: new AbortController() };
    pending = request;
    const finish = (result: BrowserElementAttachmentResult) => {
      if (pending !== request) return;
      pending = undefined;
      answer(requestId, result);
    };
    void listener({ ...attachment, kind, requestId, expiresAt }, request.controller.signal).then(finish, () => finish("failed"));
  });
  return () => {
    off();
    if (pending) {
      const { requestId, controller } = pending;
      pending = undefined;
      controller.abort();
      answer(requestId, "unavailable");
    }
  };
}
