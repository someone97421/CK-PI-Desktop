import type { NativeMenuAction } from "@pi-desktop/shared";

type SelectionSnapshot = {
  target: HTMLElement | null;
  inputRange: { start: number; end: number } | null;
  domRange: Range | null;
};

function isTextControl(node: HTMLElement | null): node is HTMLInputElement | HTMLTextAreaElement {
  if (!node) return false;
  const tag = node.tagName;
  return tag === "TEXTAREA" || tag === "INPUT";
}

function captureSelection(): SelectionSnapshot {
  const active = document.activeElement;
  const target = active && typeof (active as HTMLElement).focus === "function"
    ? (active as HTMLElement)
    : null;
  if (isTextControl(target) && target.selectionStart !== null && target.selectionEnd !== null) {
    return { target, inputRange: { start: target.selectionStart, end: target.selectionEnd }, domRange: null };
  }
  const selection = window.getSelection();
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const domRange = range && (!target || (target.contains(range.startContainer) && target.contains(range.endContainer)))
    ? range.cloneRange()
    : null;
  return { target, inputRange: null, domRange };
}

function restoreSelection(snapshot: SelectionSnapshot): void {
  const { target, inputRange, domRange } = snapshot;
  if (!target?.isConnected) return;
  target.focus({ preventScroll: true });
  if (isTextControl(target) && inputRange) {
    target.setSelectionRange(inputRange.start, inputRange.end);
    return;
  }
  if (domRange && target.contains(domRange.startContainer) && target.contains(domRange.endContainer)) {
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(domRange);
  }
}

function readSelectedText(snapshot: SelectionSnapshot): string {
  if (isTextControl(snapshot.target) && snapshot.inputRange) {
    return snapshot.target.value.slice(snapshot.inputRange.start, snapshot.inputRange.end);
  }
  return window.getSelection()?.toString() ?? "";
}

function imageExtensionForMime(mimeType: string): string {
  const subtype = mimeType.slice("image/".length).split(";")[0]?.trim().toLowerCase() ?? "";
  if (subtype === "jpeg") return "jpg";
  if (subtype === "svg+xml") return "svg";
  return subtype.replace(/[^a-z0-9]+/g, "") || "png";
}

async function readWebClipboard(): Promise<{ text: string; files: File[] }> {
  const clipboard = navigator.clipboard;
  if (!clipboard) {
    throw new Error("当前页面不是安全上下文（HTTPS/localhost），浏览器禁止网页读取剪贴板，请使用快捷键粘贴");
  }
  let readError: unknown = null;
  if (typeof clipboard.read === "function") {
    try {
      const items = await clipboard.read();
      const files: File[] = [];
      const texts: string[] = [];
      let imageIndex = 0;
      for (const item of items) {
        const imageType = item.types.find((type) => type.startsWith("image/"));
        if (imageType) {
          const blob = await item.getType(imageType);
          imageIndex += 1;
          files.push(new File([blob], `pasted-image-${imageIndex}.${imageExtensionForMime(imageType)}`, { type: imageType }));
        }
        if (item.types.includes("text/plain")) {
          texts.push(await (await item.getType("text/plain")).text());
        }
      }
      return { text: texts.join("\n"), files };
    } catch (error) {
      readError = error;
    }
  }
  if (typeof clipboard.readText === "function") {
    try {
      return { text: await clipboard.readText(), files: [] };
    } catch (error) {
      readError = error;
    }
  }
  const name = readError instanceof Error ? readError.name : "";
  if (name === "NotAllowedError" || name === "SecurityError") {
    throw new Error("浏览器未允许读取剪贴板，请允许剪贴板权限或使用快捷键粘贴");
  }
  throw readError instanceof Error ? readError : new Error("无法读取剪贴板，请使用快捷键粘贴");
}

function insertPlainTextFallback(target: HTMLElement, text: string): void {
  if (isTextControl(target)) {
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? start;
    target.setRangeText(text, start, end, "end");
    target.dispatchEvent(new Event("input", { bubbles: true }));
    return;
  }
  document.execCommand?.("insertText", false, text);
}

function dispatchClipboardPaste(target: HTMLElement, text: string, files: File[]): void {
  if (typeof ClipboardEvent === "function" && typeof DataTransfer === "function") {
    const dataTransfer = new DataTransfer();
    if (text) dataTransfer.setData("text/plain", text);
    for (const file of files) dataTransfer.items.add(file);
    const event = new ClipboardEvent("paste", {
      clipboardData: dataTransfer,
      bubbles: true,
      cancelable: true,
    });
    target.dispatchEvent(event);
    if (event.defaultPrevented) return;
  }
  if (text) insertPlainTextFallback(target, text);
}

/** Execute browser-side edit commands for the web-remote custom context menu. */
export async function executeWebNativeMenuAction(action: NativeMenuAction): Promise<void> {
  if (action === "undo" || action === "redo" || action === "selectAll") {
    document.execCommand?.(action);
    return;
  }
  if (action === "copy" || action === "cut") {
    const snapshot = captureSelection();
    if (document.execCommand?.(action)) return;
    const text = readSelectedText(snapshot);
    if (!text) return;
    if (!navigator.clipboard?.writeText) {
      throw new Error("浏览器未允许写入剪贴板，请使用快捷键复制或剪切");
    }
    await navigator.clipboard.writeText(text);
    if (action === "cut") {
      restoreSelection(snapshot);
      document.execCommand?.("delete");
    }
    return;
  }
  if (action === "paste") {
    const snapshot = captureSelection();
    if (!navigator.clipboard) {
      if (document.execCommand?.("paste")) return;
      throw new Error("当前页面不是安全上下文（HTTPS/localhost），浏览器禁止网页读取剪贴板，请使用快捷键粘贴");
    }
    const { text, files } = await readWebClipboard();
    if (!text && files.length === 0) return;
    restoreSelection(snapshot);
    const active = document.activeElement;
    const target = snapshot.target?.isConnected
      ? snapshot.target
      : (active && typeof (active as HTMLElement).focus === "function" ? (active as HTMLElement) : null);
    if (!target) return;
    dispatchClipboardPaste(target, text, files);
  }
}
