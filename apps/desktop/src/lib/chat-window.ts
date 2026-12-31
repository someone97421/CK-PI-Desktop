export function canOpenChatWindow(): boolean {
  return typeof window !== "undefined" && !!window.piDesktop?.openChatWindow;
}

export function isAdditionalChatWindow(): boolean {
  return typeof window !== "undefined" && window.piDesktop?.isAdditionalChatWindow?.() === true;
}

export function openChatWindow(sessionId?: string, detached = false): void {
  void window.piDesktop?.openChatWindow?.(sessionId, detached).catch(async (error) => {
    const { useAppStore } = await import("../stores/app-store");
    useAppStore.getState().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
  });
}
