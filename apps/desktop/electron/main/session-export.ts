import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { BrowserWindow, dialog, session } from "electron";
import { readSessionHistoryPages } from "@pi-desktop/agent-runtime";
import { contextCompactionMark, type ContextCompactionMark, type SessionDetail, type UiMessage } from "@pi-desktop/shared";
import { exportFormats, type SessionExportFile, type SessionExportHistory } from "../../shared/session-export";
import type { HostProcess } from "./host-process";

export async function readExportHistory(host: HostProcess, id: string, pending: UiMessage[]): Promise<SessionExportHistory> {
  // 快照从最新页向前读；每页还可能带上前一页最后一次压缩，按 ID 去重。
  const marks = new Map<string, ContextCompactionMark>();
  type Request = Parameters<Parameters<typeof readSessionHistoryPages>[0]["call"]>[1];
  const snapshot = await readSessionHistoryPages({
    async call<T>(method: string, params: Request) {
      const result = await host.call<T & { session?: SessionDetail }>(method, params);
      const page = result.session;
      for (const record of page?.compactions ?? (page?.compaction ? [page.compaction] : [])) {
        if (!marks.has(record.id)) marks.set(record.id, contextCompactionMark(record));
      }
      return result;
    },
  }, id);
  if (!snapshot) throw new Error("Session not found");
  const compactions = [...marks.values()].sort((a, b) => a.generation - b.generation);
  return { messages: snapshot.history, pending, compactions };
}

// 独立内存会话：避免把长对话塞进 data: URL，也不把含附件的中间 HTML 写入磁盘。
const printPages = new Map<string, string>();
async function printSession(content: string) {
  const isolated = session.fromPartition("session-export", { cache: false });
  if (!isolated.protocol.isProtocolHandled("pi-print")) {
    isolated.protocol.handle("pi-print", ({ url }) => {
      const body = printPages.get(url);
      if (!body) return new Response(null, { status: 404 });
      return new Response(`<!doctype html><html><head><meta charset="utf-8"></head><body>${body}</body></html>`, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'",
        },
      });
    });
  }
  const win = new BrowserWindow({
    show: false, skipTaskbar: true, focusable: false,
    webPreferences: { session: isolated, sandbox: true, javascript: false },
  });
  const url = `pi-print://document/${randomUUID()}`;
  printPages.set(url, content);
  try {
    win.webContents.on("will-navigate", (event) => event.preventDefault());
    await win.loadURL(url);
    return await win.webContents.printToPDF({
      pageSize: "A4", printBackground: true, displayHeaderFooter: true,
      margins: { top: 0.64, bottom: 0.72, left: 0.65, right: 0.65 },
      headerTemplate: "<span></span>",
      footerTemplate: '<div style="width:100%;text-align:center;color:#71717a;font-size:9px"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
  } finally {
    printPages.delete(url);
    if (!win.isDestroyed()) win.destroy();
  }
}

export async function saveSessionExport(owner: BrowserWindow, file: SessionExportFile): Promise<boolean> {
  const { title, format, content } = file;
  if (typeof title !== "string" || typeof content !== "string" || !Object.hasOwn(exportFormats, format)) {
    throw new Error("Invalid session export");
  }
  const base = Array.from(title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim()).slice(0, 60).join("").replace(/[. ]+$/, "") || "Conversation";
  const safeName = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(base) ? `_${base}` : base;
  const picked = await dialog.showSaveDialog(owner, {
    defaultPath: `${safeName}.${format}`,
    filters: [{ name: exportFormats[format], extensions: [format] }],
  });
  if (picked.canceled || !picked.filePath) return false;
  await writeFile(picked.filePath, format === "pdf" ? await printSession(content) : content);
  return true;
}
