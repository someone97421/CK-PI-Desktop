import { MediaStore } from "@pi-desktop/agent-runtime/media-store";
import { randomUUID } from "node:crypto";
import {
  copyFile,
  open,
  unlink,
  mkdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { basename, extname, isAbsolute, join } from "node:path";
import {
  voiceDurationMs,
  isSvgAttachment,
  SVG_MIME_TYPE,
  MEDIA_MIME_BY_EXTENSION,
  type ComposerPasteFile,
  type ComposerPastedFile,
} from "@pi-desktop/shared";

import { composerTransferFits, MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, PASTE_CHUNK_BYTES } from "../shared/composer-file-transfer.ts";

const SAFE_SESSION_ID = /^[A-Za-z0-9_-]+$/;
const IMAGE_EXTENSIONS = new Set([
  ".avif",
  ".bmp",
  ".gif",
  ".heic",
  ".jpeg",
  ".jpg",
  ".png",
  ".tif",
  ".tiff",
  ".webp",
]);

const MIME_EXTENSIONS: Record<string, string> = {
  ...Object.fromEntries(Object.entries(MEDIA_MIME_BY_EXTENSION).map(([extension, mime]) => [mime, `.${extension}`])),
  [SVG_MIME_TYPE]: ".svg",
  "image/gif": ".gif",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/tiff": ".tiff",
  "image/webp": ".webp",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/plain": ".txt",
  "application/json": ".json",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
};

const MIME_BY_EXTENSION: Record<string, string> = Object.fromEntries(
  Object.entries(MIME_EXTENSIONS).map(([mimeType, extension]) => [extension, mimeType]),
);

Object.assign(MIME_BY_EXTENSION, {
  ...Object.fromEntries(Object.entries(MEDIA_MIME_BY_EXTENSION).map(([extension, mime]) => [`.${extension}`, mime])),
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".heic": "image/heic",
  ".jpeg": "image/jpeg",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
});

function isImageMimeType(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

function isImageFile(name: string, mimeType: string): boolean {
  if (isSvgAttachment(mimeType, name)) return false;
  if (isImageMimeType(mimeType)) return true;
  return IMAGE_EXTENSIONS.has(extname(name).toLowerCase());
}

function bytesOf(data: unknown): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  throw new Error("clipboard file data is invalid");
}

function fileNameOf(name: unknown, mimeType: string, index: number): string {
  const normalized = typeof name === "string" ? name.replaceAll("\\", "/") : "";
  const leaf = basename(normalized)
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^\.+$/, "");
  const fallback = `pasted-file-${index + 1}`;
  const candidate = leaf || fallback;
  const extension = MIME_EXTENSIONS[mimeType] ?? ".bin";
  return extname(candidate) ? candidate : `${candidate}${extension}`;
}

export function mimeTypeForPath(path: string): string {
  return MIME_BY_EXTENSION[extname(path).toLowerCase()] ?? "application/octet-stream";
}

function scratchPasteRoot(dataDir: string, sessionId: string): string {
  return join(dataDir, "scratch", sessionId, "pasted");
}

function pastedOutputPath(root: string, name: string): string {
  return join(root, `pasted-${randomUUID()}-${name}`);
}

/**
 * Materialize renderer clipboard bytes in the session scratch directory.
 * Names are reduced to leaf names and every output receives a unique prefix,
 * so renderer-provided metadata cannot escape or overwrite another paste.
 */
export async function saveComposerPasteFiles(
  dataDir: string,
  sessionId: string,
  files: ComposerPasteFile[],
): Promise<ComposerPastedFile[]> {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error("invalid session id");
  }
  if (!Array.isArray(files) || files.length === 0) return [];
  if (files.length > MAX_FILES) {
    throw new Error(`too many pasted files (maximum ${MAX_FILES})`);
  }

  let totalBytes = 0;
  const prepared = files.map((file, index) => {
    if (!file || typeof file !== "object") {
      throw new Error("clipboard file is invalid");
    }
    const bytes = bytesOf(file.data);
    if (bytes.byteLength > MAX_FILE_BYTES) {
      throw new Error(`pasted file is too large (maximum ${MAX_FILE_BYTES} bytes)`);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error(`pasted files are too large (maximum ${MAX_TOTAL_BYTES} bytes)`);
    }
    const suppliedMimeType =
      typeof file.mimeType === "string" && file.mimeType.trim()
        ? file.mimeType.trim().toLowerCase()
        : "application/octet-stream";
    const mimeType = isSvgAttachment(suppliedMimeType, file.name)
      ? SVG_MIME_TYPE
      : suppliedMimeType;
    return {
      bytes,
      mimeType,
      name: fileNameOf(file.name, mimeType, index),
    };
  });

  const root = scratchPasteRoot(dataDir, sessionId);
  return Promise.all(
    prepared.map(async ({ bytes, mimeType, name }) => {
      if (voiceDurationMs(name, mimeType)) {
        const stored = await new MediaStore(join(dataDir, "attachments")).putBytes(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), mimeType);
        return { path: stored.ref, name, kind: "file" as const, mimeType, size: stored.size };
      }
      await mkdir(root, { recursive: true });
      const path = pastedOutputPath(root, name);
      await writeFile(path, bytes, { flag: "wx" });
      return {
        path,
        name,
        kind: isImageFile(name, mimeType) ? "image" : "file",
        mimeType,
        size: bytes.byteLength,
      };
    }),
  );
}

/**
 * Decide, in order, which native disk files can be copied as image
 * attachments within the same per-file and batch bounds that
 * importComposerFiles enforces. Files that do not fit are left for the
 * caller's metadata-only reference flow instead of failing the whole paste.
 */
export function selectImportableComposerImages(
  files: ReadonlyArray<{ path: string; size: number; temporary?: boolean }>,
): boolean[] {
  let count = 0;
  let totalBytes = 0;
  return files.map(({ path, size, temporary }) => {
    const name = basename(path);
    if (!temporary && !isImageFile(name, mimeTypeForPath(path))) return false;
    if (count >= MAX_FILES || !composerTransferFits(size, totalBytes)) {
      return false;
    }
    count += 1;
    totalBytes += size;
    return true;
  });
}

/** 普通选择复制到会话；仅本地桌面可为超限项提供已授权的原路径引用。 */
export async function importComposerFiles(
  dataDir: string,
  sessionId: string,
  paths: string[],
  maxTotalBytes = MAX_TOTAL_BYTES,
  overflow?: "stage" | ((path: string) => Promise<ComposerPastedFile>),
): Promise<ComposerPastedFile[]> {
  if (!SAFE_SESSION_ID.test(sessionId)) {
    throw new Error("invalid session id");
  }
  if (!Array.isArray(paths) || paths.length === 0) return [];
  if (paths.length > MAX_FILES) {
    throw new Error(`too many imported files (maximum ${MAX_FILES})`);
  }

  const prepared: Array<{
    source: string;
    name: string;
    mimeType: string;
    size: number;
    useReference: boolean;
  }> = [];
  let totalBytes = 0;
  for (const [index, rawPath] of paths.entries()) {
    if (typeof rawPath !== "string" || !rawPath.trim()) {
      throw new Error("import file path is invalid");
    }
    const requested = rawPath;
    if (!isAbsolute(requested)) {
      throw new Error("import file path must be absolute");
    }
    let source: string;
    try {
      source = await realpath(requested);
    } catch {
      throw new Error("import file was not found");
    }
    let size: number;
    try {
      const info = await stat(source);
      if (!info.isFile()) throw new Error("selected path is not a file");
      size = info.size;
    } catch (error) {
      if (error instanceof Error && error.message === "selected path is not a file") {
        throw error;
      }
      throw new Error("import file could not be read");
    }
    const useReference = overflow !== "stage" && !composerTransferFits(size, totalBytes, maxTotalBytes);
    if (useReference && !overflow) {
      if (size > MAX_FILE_BYTES) throw new Error(`imported file is too large (maximum ${MAX_FILE_BYTES} bytes)`);
      throw new Error(`imported files are too large (maximum ${maxTotalBytes} bytes)`);
    }
    if (!useReference) totalBytes += size;
    const mimeType = mimeTypeForPath(source);
    prepared.push({
      source,
      useReference,
      mimeType,
      size,
      name: fileNameOf(basename(source), mimeType, index),
    });
  }

  const root = scratchPasteRoot(dataDir, sessionId);
  return Promise.all(
    prepared.map(async ({ source, mimeType, size, name, useReference }) => {
      if (useReference && typeof overflow === "function") return overflow(source);
      const recording = name.match(/^[\w-]{22}-(pi-voice-\d+\.wav)$/)?.[1];
      if (recording && voiceDurationMs(recording, mimeType)) {
        const stored = await new MediaStore(join(dataDir, "attachments")).putFile(source, mimeType, size);
        return { path: stored.ref, name: recording, kind: "file" as const, mimeType, size: stored.size };
      }
      await mkdir(root, { recursive: true });
      const path = pastedOutputPath(root, name);
      await copyFile(source, path, fsConstants.COPYFILE_EXCL);
      return {
        path,
        name,
        kind: isImageFile(name, mimeType) ? "image" : "file",
        mimeType,
        size,
      };
    }),
  );
}

// 没有磁盘路径的浏览器 File 只能按块暂存。令牌只指向主进程独占创建的文件句柄。
export function createComposerChunkWriter(dataDir: string) {
  type Transfer = { owner: string; handle: Awaited<ReturnType<typeof open>>; file: ComposerPastedFile; written: number };
  const pending = new Map<string, { transfer: Transfer; timer: NodeJS.Timeout }>();
  async function discard({ handle, file }: Transfer) {
    await handle.close().finally(() => unlink(file.path));
  }
  return async (owner: string, input: { token?: string; name: string; mimeType: string; size: number; data: ArrayBuffer }) => {
    const bytes = bytesOf(input.data);
    if (!SAFE_SESSION_ID.test(owner) || !bytes.length || bytes.length > PASTE_CHUNK_BYTES || !Number.isSafeInteger(input.size)) {
      throw new Error("invalid clipboard chunk");
    }
    let transfer: Transfer;
    if (input.token) {
      const entry = pending.get(input.token);
      if (!entry || entry.transfer.owner !== owner) throw new Error("clipboard transfer unavailable");
      pending.delete(input.token);
      clearTimeout(entry.timer);
      transfer = entry.transfer;
    } else {
      const root = scratchPasteRoot(dataDir, owner);
      await mkdir(root, { recursive: true });
      const mimeType = input.mimeType || "application/octet-stream";
      const name = fileNameOf(input.name, mimeType, 0);
      const path = pastedOutputPath(root, name);
      const file = { path, name, kind: "file" as const, mimeType, size: input.size };
      transfer = { owner, file, handle: await open(path, "wx"), written: 0 };
    }
    try {
      if (input.size !== transfer.file.size || transfer.written + bytes.length > input.size) throw new Error("clipboard size mismatch");
      await transfer.handle.writeFile(bytes);
      transfer.written += bytes.length;
      if (transfer.written === input.size) {
        await transfer.handle.close();
        const { file } = transfer;
        if (voiceDurationMs(file.name, file.mimeType)) {
          const stored = await new MediaStore(join(dataDir, "attachments")).putFile(file.path, file.mimeType, file.size);
          await unlink(file.path);
          return { file: { ...file, path: stored.ref } };
        }
        return { file };
      }
      const token = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(token);
        void discard(transfer).catch(error => console.warn("清理未完成的附件失败", error));
      }, 120_000).unref();
      pending.set(token, { transfer, timer });
      return { token };
    } catch (error) {
      await discard(transfer);
      throw error;
    }
  };
}
