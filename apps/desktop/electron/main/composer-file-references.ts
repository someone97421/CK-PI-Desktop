import { randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { ErrorCodes, type ComposerPastedFile } from "@pi-desktop/shared";
import { importComposerFiles, mimeTypeForPath, selectImportableComposerImages } from "./composer-paste.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type FileReference =
  | { version: 1; path: string; projectPath: string; sessionId: string }
  | { version: 2; path: string; projectPath?: string; sessionId: string };

async function referenceRoot(dataDir: string): Promise<string> {
  const data = await realpath(dataDir);
  const root = join(data, "composer-file-references");
  await mkdir(root, { recursive: true });
  if (await realpath(root) !== root) throw new Error("file reference directory was redirected");
  return root;
}

/** Called only with paths consumed from a sender-bound native selection. */
export async function referenceComposerFiles(
  dataDir: string,
  sessionId: string,
  projectPath: string | undefined,
  paths: string[],
): Promise<Array<ComposerPastedFile & { localReference: string }>> {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("invalid session id");
  if (paths.length > 20) throw new Error("too many referenced files (maximum 20)");
  const project = projectPath ? await realpath(projectPath) : undefined;
  const prepared = await Promise.all(paths.map(async path => {
    if (!isAbsolute(path)) throw new Error("file reference path must be absolute");
    const canonical = await realpath(path);
    const info = await stat(canonical);
    if (!info.isFile()) throw new Error("selected path is not a file");
    return { path: canonical, size: info.size };
  }));
  const root = await referenceRoot(dataDir);
  return Promise.all(prepared.map(async ({ path, size }) => {
    const localReference = randomUUID();
    const record: FileReference = { version: 2, path, ...(project ? { projectPath: project } : {}), sessionId };
    await writeFile(join(root, `${localReference}.json`), JSON.stringify(record), { flag: "wx", mode: 0o600 });
    return { path, name: basename(path), kind: "file" as const, mimeType: mimeTypeForPath(path), size, localReference };
  }));
}

/** Discard a record that Main created but never returned to the composer. */
export async function discardComposerFileReference(dataDir: string, localReference: string): Promise<void> {
  if (!UUID.test(localReference)) throw new Error("invalid file reference id");
  const root = await referenceRoot(dataDir);
  const recordPath = join(root, `${localReference}.json`);
  const canonical = await realpath(recordPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (canonical === null) return;
  if (canonical !== recordPath) throw new Error("file reference record was redirected");
  await rm(recordPath, { force: true });
}

/**
 * Copy images and ephemeral clipboard files while their bytes are available.
 * Ordinary disk files can keep a live reference to the original path.
 * Keep a slot for each path so the renderer can preserve mixed file/folder order.
 * Called only with paths consumed from a sender-bound native selection.
 */
export async function pasteComposerClipboardFiles(
  dataDir: string,
  sessionId: string,
  projectPath: string | undefined,
  paths: string[],
  temporaryRoots: readonly string[] = [],
): Promise<Array<ComposerPastedFile | null>> {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) throw new Error("invalid session id");
  if (paths.length > 20) throw new Error("too many referenced files (maximum 20)");
  if (paths.some(path => !isAbsolute(path))) throw new Error("file reference path must be absolute");
  const roots = await Promise.all(temporaryRoots.map(root => realpath(root).catch(() => root)));
  const sources = await Promise.all(paths.map(async path => {
    try {
      const canonical = await realpath(path);
      const info = await stat(canonical);
      const temporary = roots.some(root => {
        const rel = relative(root, canonical);
        return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
      });
      return info.isFile() ? { path: canonical, size: info.size, temporary } : null;
    } catch {
      return null;
    }
  }));
  const importable = selectImportableComposerImages(sources.filter(source => source !== null));
  let sourceIndex = 0;
  return Promise.all(sources.map(async source => {
    if (!source) return null;
    const copy = importable[sourceIndex++];
    try {
      // 剪贴板临时源随时可能消失，大文件也要先复制到会话，不保留悬空路径。
      const files = copy || source.temporary
        ? await importComposerFiles(dataDir, sessionId, [source.path], source.size, source.temporary ? "stage" : undefined)
        : await referenceComposerFiles(dataDir, sessionId, projectPath, [source.path]);
      return files[0] ?? null;
    } catch {
      return null;
    }
  }));
}

/** Refresh metadata only; reading contents still belongs to normal tool admission. */
export async function resolveComposerFileReference(
  dataDir: string,
  projectPath: string | undefined,
  path: string,
  localReference: string,
  sessionId?: string,
): Promise<ComposerPastedFile> {
  if (!UUID.test(localReference)) {
    throw Object.assign(new Error("local file reference is unavailable in this context"), { errorCode: ErrorCodes.PATH_OUTSIDE_WORKSPACE });
  }
  const root = await referenceRoot(dataDir);
  const recordPath = join(root, `${localReference}.json`);
  if (await realpath(recordPath) !== recordPath) throw new Error("file reference record was redirected");
  const record: FileReference = JSON.parse(await readFile(recordPath, "utf8"));
  const belongs = record.projectPath
    ? Boolean(projectPath && record.projectPath === await realpath(projectPath))
    : record.version === 2 && Boolean(sessionId && record.sessionId === sessionId);
  if ((record.version !== 1 && record.version !== 2) || record.path !== path || !belongs) {
    throw Object.assign(new Error("local file reference does not belong to this context or is unavailable"), { errorCode: ErrorCodes.PATH_OUTSIDE_WORKSPACE });
  }
  try {
    if (await realpath(path) !== path) throw new Error("referenced file was redirected");
    const info = await stat(path);
    if (!info.isFile()) throw new Error("referenced path is not a file");
    return { path, name: basename(path), kind: "file", mimeType: mimeTypeForPath(path), size: info.size, localReference };
  } catch (cause) {
    throw Object.assign(new Error(`Referenced file is unavailable: ${path}`, { cause }), { errorCode: ErrorCodes.NOT_FOUND });
  }
}
