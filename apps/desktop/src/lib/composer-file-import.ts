import { IPC, type ComposerPastedFile } from "@pi-desktop/shared";
import { composerTransferFits, MAX_FILES, PASTE_CHUNK_BYTES } from "../../electron/shared/composer-file-transfer";
import { api, invoke } from "./api";

async function stageChunks(file: File, sessionId?: string | null, draftId?: string) {
  let token: string | undefined;
  for (let offset = 0; offset < file.size; offset += PASTE_CHUNK_BYTES) {
    const data = await file.slice(offset, offset + PASTE_CHUNK_BYTES).arrayBuffer();
    const result = await invoke<{ token: string } | { file: ComposerPastedFile }>(IPC.invoke.composerPasteFiles, {
      sessionId, draftId, chunk: { token, name: file.name, mimeType: file.type, size: file.size, data },
    });
    if ("file" in result) return result.file;
    token = result.token;
  }
  throw new Error("Incomplete clipboard transfer");
}

/** 读取字节前分流，避免大文件先占用渲染进程内存。按原索引合并不同来源的 chip。 */
export async function stageComposerFiles(files: readonly File[], sessionId: string | null | undefined, draftId: string | undefined,
  local: boolean, source?: "recording") {
  if (files.length > MAX_FILES) throw new Error(`too many pasted files (maximum ${MAX_FILES})`);
  const ordinary: number[] = [];
  const native: number[] = [];
  const chunks: number[] = [];
  let used = 0;
  files.forEach((file, index) => {
    if (composerTransferFits(file.size, used)) {
      ordinary.push(index);
      used += file.size;
    } else if (local && api.getDroppedFilePath(file)) native.push(index);
    else chunks.push(index);
  });
  const staged: ComposerPastedFile[] = [];
  if (native.length) {
    const { token } = await invoke<{ token: string }>(IPC.invoke.composerPickFiles, native.map(i => files[i]));
    const result = await api.importFiles(sessionId, token, draftId, "path");
    native.forEach((index, i) => { staged[index] = result.files[i]; });
  }
  if (ordinary.length) {
    const payload = await Promise.all(ordinary.map(async i => ({
      name: files[i].name || undefined, mimeType: files[i].type || undefined, data: await files[i].arrayBuffer(),
      ...(source === "recording" && { recordHistory: false }),
    })));
    const result = await api.pasteFiles(sessionId, payload, draftId);
    ordinary.forEach((index, i) => { staged[index] = result.files[i]; });
  }
  for (const index of chunks) staged[index] = await stageChunks(files[index], sessionId, draftId);
  return { files: staged };
}
