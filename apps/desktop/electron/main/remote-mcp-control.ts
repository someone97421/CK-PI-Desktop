import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { IPC } from "@pi-desktop/shared";
import type { AgentHostBridge } from "./agent-host-bridge";
import type { HostProcess } from "./host-process";
import { stripSecretMaterial, type McpControlController, type McpControlInvokeInput, type McpControlOperation } from "./mcp-control";
import { CONNECTOR_MODEL_CONFIGURATION } from "./runtime/session-configuration";
import { connectorQueueKey } from "./runtime/user-message-provenance";
import { resolveSessionWorkspace } from "./runtime/session-workspace";
import { editProjectFiles, readProjectFiles } from "./remote-mcp-project-files";
import { ProjectTasks } from "./remote-project-tasks";

export const REMOTE_CONNECTOR_PLUGIN_ID = "local.lan-remote-control";
export const REMOTE_CONNECTOR_OPERATIONS: McpControlOperation[] = [
  { id: "connector/call", channel: "internal:remote-connector", description: "远控连接器业务调用", risk: "write", argumentShape: ["toolName", "input", "actorId"], pluginOnly: true },
  { id: "connector/credentials/read", channel: "internal:remote-connector", description: "读取远控连接器凭据", risk: "read", argumentShape: [], pluginOnly: true },
  { id: "connector/credentials/write", channel: "internal:remote-connector", description: "保存远控连接器凭据", risk: "write", argumentShape: ["json"], pluginOnly: true },
];

type Fields = Record<string, unknown>;
type Session = Fields & { id: string; projectPath?: string; temporaryWorkspacePath?: string; messages?: Fields[] };
type Project = Fields & { id: number; path: string };
type Artifact = { artifactId: string; name: string; source: "scratch" | "attachment" | "recorded"; sizeBytes: number; path: string; dev: number; ino: number };
type SecureStorage = {
  isEncryptionAvailable(): boolean;
  getSelectedStorageBackend?(): string;
  encryptString(text: string): Buffer;
  decryptString(data: Buffer): string;
};

type Receipt = { fingerprint: string; updatedAt: number } & (
  { status: "pending" } | { status: "result"; result: Record<string, unknown> }
);

const fail = (code: string, message: string): never => { throw Object.assign(new Error(message), { code }); };
const invalid = (message: string): never => fail("INVALID_PARAMS", message);
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const credentialsName = "remote-connector-credentials.enc";
const receiptsName = "remote-connector-receipts.json";
const receiptMaxCount = 2048;
const receiptMaxAge = 7 * 24 * 60 * 60 * 1000;
const digestPattern = /^[a-f0-9]{64}$/;
const artifactLimit = 1024 * 1024;
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const isMissing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
const publicText = (text: string): string => text
  .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[已隐藏]")
  .replace(/<(think|thinking|analysis)(?:\s[^>]*)?>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
  .replace(/\bBearer\s+[\w.+/=-]+/gi, "Bearer [已隐藏]")
  .replace(/\b(?:sk-(?:proj-|ant-)?|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{12,}/g, "[已隐藏]")
  .replace(/(["']?\b(?:api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|client[-_ ]?secret|password|authorization)["']?\s*[:=]\s*)(?:"[^"\n]+"|'[^'\n]+'|[^\s,;}"']+)/gi, "$1[已隐藏]");

function publicValue(value: unknown): unknown {
  if (typeof value === "string") return publicText(value);
  if (Array.isArray(value)) return value.filter((entry) => !entry || typeof entry !== "object" ||
    !/^(?:thinking|reasoning|redacted_thinking|hidden_reasoning)$/i.test(String((entry as Fields).type))).map(publicValue);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !/^(?:thinking|reasoning|hiddenReasoning|providerReplay|modelSystem|permissionMode|targetPermissionMode|toolArgs|toolResult|credentials|idempotencyKey)$/i.test(key),
  ).map(([key, entry]) => [key, publicValue(entry)]));
}

function obj(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : invalid("input must be an object");
}

function str(value: unknown, name: string, max = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) return invalid(`${name} must be a nonempty string`);
  return value;
}

function integer(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max
    ? value : invalid(`${name} is out of range`);
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, nested]) => [key, canonical(nested)]));
}

async function writeAtomically(path: string, contents: string | Buffer): Promise<void> {
  const temporary = `${path}.${randomUUID()}`;
  try {
    await writeFile(temporary, contents, { mode: 0o600, flag: "wx", flush: true });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

const macHeader = Buffer.from("CKMCP\x01");
type CredentialAction = "create" | "seal" | "open" | "authorize" | "authorize-create";

function runMacHelper(action: CredentialAction, input: Buffer): Promise<Buffer> {
  const helper = join(process.resourcesPath, "../Helpers/ck-remote-credentials");
  return new Promise((resolve, reject) => {
    // 密文、明文只经过匿名管道，不放进命令行、环境变量或错误信息。
    const child = execFile(helper, [action], {
      encoding: "buffer", maxBuffer: 4 * 1024 * 1024, timeout: action.startsWith("authorize") ? 0 : 10_000,
    }, (error, stdout) => {
      if (error || !stdout.length) reject(new Error("远控凭据助手不可用"));
      else resolve(stdout);
    });
    child.stdin!.on("error", reject).end(input);
  });
}

export function createMacConnectorCredentials(dataDir: string, legacy: SecureStorage, run = runMacHelper) {
  const path = join(dataDir, credentialsName);
  const load = () => readFile(path).catch(error => {
    if (isMissing(error)) return null;
    throw error;
  });
  const isCurrent = (data: Buffer) => data.subarray(0, macHeader.length).equals(macHeader);
  const unavailable = () => fail("SECURE_STORAGE_UNAVAILABLE", "远控 MCP 凭据不可用。请在本机应用菜单中选择「修复远控凭据」，再刷新此页。");

  // 旧 safeStorage 解密只能由启动迁移或本机手动修复发起，不能由插件请求触发。
  async function prepare(interactive = false) {
    const data = await load();
    if (data && isCurrent(data)) {
      if (interactive) {
        const body = data.subarray(macHeader.length);
        await run("authorize", body);
        await run("open", body);
      }
      return;
    }
    if (!data && !interactive) return;
    let json = "{}";
    if (data) {
      if (data.toString("ascii", 0, 3) !== "v10" || !legacy.isEncryptionAvailable()) return unavailable();
      json = legacy.decryptString(data);
      JSON.parse(json);
    }
    const plain = Buffer.from(json);
    const sealed = await run(interactive ? "authorize-create" : "create", plain);
    if (!(await run("open", sealed)).equals(plain)) return unavailable();
    if (data) await writeAtomically(path, Buffer.concat([macHeader, sealed]));
  }

  return {
    prepare,
    async read() {
      try {
        const data = await load();
        if (!data) return null;
        if (!isCurrent(data)) return unavailable();
        return (await run("open", data.subarray(macHeader.length))).toString("utf8");
      } catch { return unavailable(); }
    },
    async write(json: string) {
      try {
        const data = await load();
        if (data && !isCurrent(data)) return unavailable();
        const sealed = await run(data ? "seal" : "create", Buffer.from(json));
        await mkdir(dataDir, { recursive: true });
        await writeAtomically(path, Buffer.concat([macHeader, sealed]));
        return { ok: true };
      } catch { return unavailable(); }
    },
  };
}

function isReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== "object") return false;
  const { fingerprint, updatedAt, status, result } = value as Fields;
  return typeof fingerprint === "string" && digestPattern.test(fingerprint) && Number.isSafeInteger(updatedAt) && (
    status === "pending" || (status === "result" && Boolean(result) && typeof result === "object" && !Array.isArray(result))
  );
}

export function createRemoteMcpControl(options: {
  dataDir: string;
  safeStorage: SecureStorage;
  macCredentials?: ReturnType<typeof createMacConnectorCredentials>;
  getHost: () => Pick<HostProcess, "call"> | null;
  getBridge: () => AgentHostBridge | null;
  invokeIpc: (channel: string, args: readonly unknown[]) => Promise<unknown>;
  onQuit?: (cleanup: () => void) => void;
}) {
  const projectTasks = new ProjectTasks(options.dataDir);
  options.onQuit?.(() => projectTasks.shutdown());
  const credentialsPath = join(options.dataDir, credentialsName);
  const receiptsPath = join(options.dataDir, receiptsName);
  const durableInFlight = new Map<string, { fingerprint: string; result: Promise<unknown> }>();
  let receiptWrites = Promise.resolve();

  function withReceipts<T>(action: (receipts: Map<string, Receipt>) => Promise<T>): Promise<T> {
    const task = receiptWrites.then(async () => {
      const receipts = new Map<string, Receipt>();
      try {
        const data = obj(JSON.parse(await readFile(receiptsPath, "utf8")));
        for (const [key, receipt] of Object.entries(data)) {
          if (!digestPattern.test(key) || !isReceipt(receipt)) throw new Error("invalid connector receipt");
          receipts.set(key, receipt);
        }
      } catch (error) {
        if (!isMissing(error)) return fail("IDEMPOTENCY_STORAGE_UNAVAILABLE", "无法读取连接器请求回执");
      }
      return action(receipts);
    });
    receiptWrites = task.then(() => undefined, () => undefined);
    return task;
  }

  async function saveReceipts(receipts: Map<string, Receipt>): Promise<void> {
    try {
      await mkdir(options.dataDir, { recursive: true });
      await writeAtomically(receiptsPath, JSON.stringify(Object.fromEntries(receipts)));
    } catch {
      fail("IDEMPOTENCY_STORAGE_UNAVAILABLE", "无法保存连接器请求回执");
    }
  }

  async function durableCall(key: string, fingerprint: string, run: () => Promise<unknown>): Promise<unknown> {
    const existing = durableInFlight.get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint) return fail("CONFLICT", "idempotency key was used with different arguments");
      return existing.result;
    }
    const result = (async () => {
      const previous = await withReceipts(async (receipts) => {
        const now = Date.now();
        for (const [id, receipt] of receipts) {
          if (receipt.updatedAt <= now - receiptMaxAge) receipts.delete(id);
        }
        const receipt = receipts.get(key);
        if (receipt) return receipt;
        if (receipts.size >= receiptMaxCount) return fail("RESOURCE_EXHAUSTED", "连接器请求回执已达保留上限");
        receipts.set(key, { status: "pending", fingerprint, updatedAt: now });
        await saveReceipts(receipts);
      });
      if (previous) {
        if (previous.fingerprint !== fingerprint) return fail("CONFLICT", "idempotency key was used with different arguments");
        if (previous.status === "pending") return fail("IDEMPOTENCY_RESULT_UNKNOWN", "该请求的结果待确认");
        return previous.result;
      }
      let rawResult: unknown;
      try {
        rawResult = await run();
      } catch (error) {
        const code = (error as { code?: string })?.code;
        if (code && ["INVALID_PARAMS", "NOT_FOUND", "UNSUPPORTED", "NOT_ACCEPTED", "FORBIDDEN", "PERMISSION_DENIED"].includes(code)) {
          await withReceipts(async (receipts) => {
            if (receipts.get(key)?.status === "pending") {
              receipts.delete(key);
              await saveReceipts(receipts);
            }
          }).catch(() => undefined);
        }
        throw error;
      }
      const response = obj(JSON.parse(JSON.stringify(rawResult)));
      try {
        await withReceipts(async (receipts) => {
          receipts.set(key, { status: "result", fingerprint, updatedAt: Date.now(), result: response });
          await saveReceipts(receipts);
        });
      } catch {
        return fail("IDEMPOTENCY_RESULT_UNKNOWN", "操作已返回，但未能保存回执，结果待确认");
      }
      return response;
    })();
    durableInFlight.set(key, { fingerprint, result });
    try { return await result; }
    finally { durableInFlight.delete(key); }
  }
  const requireHost = () => options.getHost() ?? fail("HOST_UNAVAILABLE", "host unavailable");
  const requireBridge = () => options.getBridge() ?? fail("HOST_UNAVAILABLE", "agent host unavailable");
  const ipc = async <T>(channel: string, ...args: unknown[]): Promise<T> => await options.invokeIpc(channel, args) as T;

  async function credentials(operation: string, args: readonly unknown[]) {
    const writing = operation === "connector/credentials/write";
    if (args.length !== Number(writing)) invalid("invalid credential operation arguments");
    let json: string | undefined;
    if (writing) {
      json = str(args[0], "credentials JSON", 1024 * 1024);
      try { JSON.parse(json); } catch { invalid("invalid credentials JSON"); }
    }
    if (options.macCredentials) {
      return json === undefined ? options.macCredentials.read() : options.macCredentials.write(json);
    }
    const storage = options.safeStorage;
    if (!storage.isEncryptionAvailable() || (process.platform === "linux" && storage.getSelectedStorageBackend?.() === "basic_text")) {
      return fail("SECURE_STORAGE_UNAVAILABLE", "secure storage unavailable");
    }
    if (json === undefined) {
      try { return storage.decryptString(await readFile(credentialsPath)); }
      catch (error) {
        if (isMissing(error)) return null;
        return fail("CREDENTIALS_READ_FAILED", "unable to read connector credentials");
      }
    }
    try {
      const encrypted = storage.encryptString(json);
      await mkdir(options.dataDir, { recursive: true });
      await writeAtomically(credentialsPath, encrypted);
      return { ok: true };
    } catch {
      return fail("CREDENTIALS_WRITE_FAILED", "unable to save connector credentials");
    }
  }

  async function projects() {
    const result = await ipc<{ projects: Project[] }>(IPC.invoke.projectList);
    return result.projects;
  }

  async function session(id: string, messageLimit = 1) {
    const result = await ipc<{ session?: Session; pendingAsks?: unknown[] }>(IPC.invoke.sessionGet, { id, messageLimit });
    if (!result.session) return fail("NOT_FOUND", "session not found");
    return { ...result, session: result.session };
  }

  function publicSession(value: Session, allProjects: Project[] = []): Fields {
    const { id, title, projectPath, temporaryWorkspacePath, providerId, modelId, thinkingLevel, messageCount, createdAt, updatedAt, lastUserMessageAt, source } = value;
    return {
      id, sessionId: id, title, providerId, modelId, thinkingLevel, messageCount, createdAt, updatedAt, lastUserMessageAt, source,
      projectId: allProjects.find((item) => item.path === projectPath)?.id.toString() ?? null,
      temporary: !projectPath && Boolean(temporaryWorkspacePath),
    };
  }

  async function workspacePath(sessionId: string, requested: string) {
    const { session: summary } = await session(sessionId);
    if (summary.remoteWorkspace || sessionId.startsWith("native-pi:")) return fail("UNSUPPORTED", "仅支持桌面本地会话的工作区文件");
    const workspace = await resolveSessionWorkspace(requireHost(), sessionId, summary);
    const root = await realpath(workspace.path);
    const target = await realpath(resolve(workspace.path, requested));
    if (target !== root && !within(root, target)) return fail("FORBIDDEN", "路径不在会话工作区内");
    const protectedDir = await realpath(options.dataDir);
    if ((target === protectedDir || within(protectedDir, target)) && !within(join(protectedDir, "scratch"), root)) {
      return fail("FORBIDDEN", "应用内部数据不属于可读取的工作区文件");
    }
    return { target, path: relative(root, target).split(sep).join("/") || "." };
  }

  async function artifactEntries(sessionId: string): Promise<Artifact[]> {
    const { session: summary } = await session(sessionId);
    if (summary.remoteWorkspace || sessionId.startsWith("native-pi:")) return fail("UNSUPPORTED", "session artifacts are unavailable");
    const host = requireHost();
    const [{ path: scratch }, { artifacts }] = await Promise.all([
      host.call<{ path: string }>("session.getScratchPath", { sessionId }),
      host.call<{ artifacts: { path: string }[] }>("artifacts.list", { sessionId, limit: 500 }),
    ]);
    const root = summary.projectPath || summary.temporaryWorkspacePath;
    const entries = new Map<string, Artifact>();
    const protectedDir = await realpath(options.dataDir);
    const expectedScratch = resolve(protectedDir, "scratch", basename(scratch));
    const scratchReal = await realpath(scratch).catch((error) => { if (!isMissing(error)) throw error; return null; });
    const scratchRoot = scratchReal === expectedScratch ? scratchReal : null;
    async function add(base: string, candidate: string, source: Artifact["source"]) {
      const target = await realpath(candidate).catch((error) => { if (!isMissing(error)) throw error; return null; });
      if (!target || !within(base, target) || (within(protectedDir, target) && (!scratchRoot || !within(scratchRoot, target)))) return;
      const info = await stat(target);
      if (!info.isFile() || entries.has(target)) return;
      const name = relative(base, target).split(sep).join("/");
      entries.set(target, {
        artifactId: digest(JSON.stringify([sessionId, source, name])), name, path: target, source,
        sizeBytes: info.size, dev: info.dev, ino: info.ino,
      });
    }
    async function walk(base: string, dir: string, depth: number) {
      if (depth > 16 || entries.size >= 500) return;
      const children = await readdir(dir, { withFileTypes: true });
      for (const child of children.sort((a, b) => a.name.localeCompare(b.name))) {
        if (entries.size >= 500) break;
        const childPath = join(dir, child.name);
        if (child.isDirectory()) await walk(base, childPath, depth + 1);
        else if (child.isFile()) await add(base, childPath, relative(base, childPath).split(sep)[0] === "pasted" ? "attachment" : "scratch");
      }
    }
    if (scratchRoot) await walk(scratchRoot, scratchRoot, 0);
    if (root) {
      const realRoot = await realpath(root).catch((error) => { if (!isMissing(error)) throw error; return null; });
      if (realRoot) for (const item of artifacts) {
        if (!item.path.startsWith("@/scratch/")) await add(realRoot, resolve(realRoot, item.path), "recorded");
      }
    }
    return [...entries.values()];
  }

  async function call(tool: string, input: Fields, actorId: string, control: McpControlController): Promise<unknown> {
    const s = (name: string, max?: number) => str(input[name], name, max);
    const o = (name: string, max?: number) => input[name] === undefined ? undefined : s(name, max);
    const sid = () => s("sessionId");
    const project = async (id: string) => (await projects()).find(({ id: stored }) => String(stored) === id) ?? fail("NOT_FOUND", "project not found");
    const invoke = <T>(operation: string, ...args: unknown[]) => control.invoke({ operation, args, source: "plugin", confirm: true, connectorRequest: true }) as Promise<T>;
    const modelPatch = () => ({ providerId: o("providerId"), modelId: o("modelId"), thinkingLevel: o("thinkingLevel") });
    const listLimit = (fallback = 50) => integer(input.limit, "limit", 1, 100, fallback);
    const offset = () => integer(input.offset, "offset", 0, 100_000, 0);
    const queueEntry = (sessionId: string) => {
      const key = s("queueItemId");
      return requireBridge().queue.list(sessionId).find((entry) => connectorQueueKey(entry.id) === key) ?? fail("NOT_FOUND", "queue item not found in this session");
    };
    const model = (value: Fields) => ({ providerId: value.providerId ?? null, modelId: value.modelId ?? null, thinkingLevel: value.thinkingLevel ?? null });
    switch (tool) {
      case "run_project_task": return projectTasks.run(await project(s("projectId")), input.taskType);
      case "read_project_task_output": return projectTasks.read(await project(s("projectId")), s("taskId"), integer(input.cursor, "cursor", 0, Number.MAX_SAFE_INTEGER, 0));
      case "stop_project_task": return projectTasks.stop(await project(s("projectId")), s("taskId"));
      case "read_project_files": return readProjectFiles(requireHost(), s("projectId"), input.entries);
      case "edit_project_files": return editProjectFiles(requireHost(), s("projectId"), input.entries);
      case "list_projects": return { projects: (await projects()).map((item) => ({ ...item, id: String(item.id), projectId: String(item.id) })) };
      case "get_project": {
        const item = await project(s("projectId"));
        return { project: { ...item, id: String(item.id), projectId: String(item.id) } };
      }
      case "get_current_project": {
        const { workspace } = await requireHost().call<{ workspace: { path: string } | null }>("workspace.get");
        const item = workspace && (await projects()).find(({ path }) => path === workspace.path);
        return { project: item ? { ...item, id: String(item.id), projectId: String(item.id) } : null };
      }
      case "select_project": return invoke("project/set", (await project(s("projectId"))).path);
      case "clear_current_project": return invoke("project/clear");
      case "list_sessions": {
        const projectId = o("projectId");
        const projectPath = projectId ? (await project(projectId)).path : undefined;
        const [result, allProjects] = await Promise.all([
          ipc<{ sessions: Session[] }>(IPC.invoke.sessionList), projects(),
        ]);
        const start = offset();
        const limit = listLimit();
        const matches = result.sessions.filter((value) => !projectPath || value.projectPath === projectPath);
        return { sessions: matches.slice(start, start + limit).map((value) => publicSession(value, allProjects)), nextOffset: matches.length > start + limit ? start + limit : null };
      }
      case "search_sessions": {
        const projectId = o("projectId");
        const numericProjectId = projectId ? (await project(projectId)).id : undefined;
        const result = await requireHost().call<{ hits: (Fields & { session: Session })[]; nextOffset: number | null }>("search.sessions", { query: s("query", 4096), projectId: numericProjectId, offset: offset(), limit: listLimit() });
        const allProjects = await projects();
        return { ...result, hits: result.hits.map(({ session: value, matches, ...hit }) => ({
          ...hit, session: publicSession(value, allProjects),
          matches: Array.isArray(matches) ? matches.map(({ messageId, role, createdAt }) => ({ messageId, role, createdAt })) : [],
        })) };
      }
      case "get_session": case "open_session": {
        const { session: value } = tool === "open_session" ? await invoke<{ session: Session }>("session/open", sid()) : await session(sid());
        return { session: publicSession(value, await projects()) };
      }
      case "list_messages": {
        const sessionId = sid();
        const cursor = o("cursor", 2048);
        const prefix = digest(sessionId) + ".";
        const before = cursor ? Number(cursor.slice(prefix.length)) : undefined;
        if (cursor && (!cursor.startsWith(prefix) || !/^\d+$/.test(cursor.slice(prefix.length)) || !Number.isSafeInteger(before))) return invalid("invalid cursor");
        const result = await ipc<{ session?: Session & { messageStart?: number; hasMoreBefore?: boolean } }>(IPC.invoke.sessionGet, {
          id: sessionId, messageBefore: before, messageLimit: listLimit(), contentLimit: 16000,
        });
        if (!result.session) return fail("NOT_FOUND", "session not found");
        const { messages, messageStart, hasMoreBefore } = result.session;
        return {
          sessionId,
          messages: messages?.filter(({ modelSystem }) => !modelSystem).map(({ id, role, content, createdAt, status, taskId, toolName }) => ({ id, role, content: role === "tool" ? undefined : content, createdAt, status, turnId: taskId, toolName })) ?? [],
          hasMore: Boolean(hasMoreBefore),
          nextCursor: hasMoreBefore ? `${prefix}${messageStart}` : null,
        };
      }
      case "get_session_todos": return requireHost().call("todos.get", { sessionId: sid() });
      case "get_session_usage": return ipc(IPC.invoke.sessionUsageCost, { sessionId: sid() });
      case "get_session_changes": return requireHost().call("review.changes", { sessionId: sid(), turnId: o("runId") });
      case "list_workspace_files": {
        const sessionId = sid();
        const { target, path } = await workspacePath(sessionId, o("path", 4096) ?? ".");
        const start = integer(input.offset, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
        const limit = listLimit();
        const entries = (await readdir(target, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
        return {
          sessionId, path,
          entries: entries.slice(start, start + limit).map((entry) => ({
            name: entry.name, path: path === "." ? entry.name : `${path}/${entry.name}`,
            type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : entry.isSymbolicLink() ? "symlink" : "other",
          })),
          nextOffset: start + limit < entries.length ? start + limit : null,
        };
      }
      case "read_workspace_file": {
        const sessionId = sid();
        const { target, path } = await workspacePath(sessionId, s("path", 4096));
        const offset = integer(input.offset, "offset", 0, Number.MAX_SAFE_INTEGER, 0);
        const maxBytes = integer(input.maxBytes, "maxBytes", 4, artifactLimit, 64 * 1024);
        const encoding = input.encoding ?? "utf8";
        if (encoding !== "utf8" && encoding !== "base64") return invalid("encoding must be utf8 or base64");
        const file = await open(target, constants.O_RDONLY);
        try {
          const opened = await file.stat();
          if (!opened.isFile()) return fail("UNSUPPORTED", "路径不是可读取的普通文件");
          if (offset > opened.size) return invalid("offset exceeds file size");
          const buffer = Buffer.alloc(Math.min(maxBytes, opened.size - offset));
          const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
          const bytes = buffer.subarray(0, bytesRead);
          let content: string;
          let consumed = bytesRead;
          if (encoding === "base64") content = bytes.toString("base64");
          else {
            try {
              content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: offset + bytesRead < opened.size });
            } catch {
              return fail("INVALID_ENCODING", "此位置无法按 UTF-8 读取；文本续读请使用 nextOffset，二进制文件请使用 base64");
            }
            consumed = Buffer.byteLength(content, "utf8");
          }
          if (consumed === 0 && offset < opened.size) return fail("CONFLICT", "文件在读取期间变化，请重新读取");
          const end = offset + consumed;
          return { sessionId, path, encoding, content, sizeBytes: opened.size, offset, bytesRead: consumed, nextOffset: end < opened.size ? end : null };
        } finally { await file.close(); }
      }
      case "list_artifacts": return { artifacts: (await artifactEntries(sid())).slice(0, listLimit()).map(({ artifactId, name, source, sizeBytes }) => ({ artifactId, name, source, sizeBytes })) };
      case "read_artifact": {
        const id = s("artifactId");
        const artifact = (await artifactEntries(sid())).find((entry) => entry.artifactId === id) ?? fail("NOT_FOUND", "artifact not found in this session");
        if (artifact.sizeBytes > artifactLimit) return fail("PAYLOAD_TOO_LARGE", "artifact is too large");
        const file = await open(artifact.path, constants.O_RDONLY);
        try {
          const info = await file.stat();
          if (!info.isFile()) return fail("NOT_FOUND", "artifact changed");
          if (info.size > artifactLimit) return fail("PAYLOAD_TOO_LARGE", "artifact is too large");
          const buffer = Buffer.alloc(artifactLimit + 1);
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
          if (bytesRead > artifactLimit) return fail("PAYLOAD_TOO_LARGE", "artifact is too large");
          return { artifactId: id, name: artifact.name, encoding: "base64", content: buffer.subarray(0, bytesRead).toString("base64") };
        } finally { await file.close(); }
      }
      case "create_session": case "create_temporary_session": {
        const temporary = tool === "create_temporary_session";
        const projectId = temporary ? undefined : o("projectId");
        if (temporary && input.projectId !== undefined) return invalid("temporary sessions cannot have a projectId");
        const selectedProject = projectId ? await project(projectId) : undefined;
        const projectPath = selectedProject?.path;
        const draftId = temporary ? randomUUID() : undefined;
        const temporaryWorkspacePath = draftId ? join(options.dataDir, "scratch", draftId) : undefined;
        if (temporaryWorkspacePath) await mkdir(temporaryWorkspacePath, { recursive: true });
        const { session: value } = await invoke<{ session: Session }>("session/create", { title: o("title", 200), projectPath, temporaryWorkspacePath, draftId, ...modelPatch() });
        return { status: "completed", sessionId: value.id, session: publicSession(value, selectedProject ? [selectedProject] : []) };
      }
      case "rename_session": return invoke("session/rename", sid(), s("title", 200));
      case "fork_session": {
        const { session: value } = await invoke<{ session: Session }>("session/fork", { sessionId: sid(), title: o("title", 200), throughMessageId: o("throughMessageId") });
        return { session: publicSession(value, await projects()) };
      }
      case "move_session": return invoke("session/moveProject", { sessionId: sid(), projectPath: (await project(s("projectId"))).path });
      case "list_models": {
        const providers = o("providerId") ? [s("providerId")] : (await requireHost().call<{ providers: { id: string }[] }>("providers.list")).providers.map(({ id }) => id);
        const groups = await Promise.all(providers.map(async (providerId) => ({ providerId, ...await ipc<Fields>(IPC.invoke.providersListModels, { providerId, source: "cache" }) })));
        return { providers: groups };
      }
      case "get_session_model": {
        const { session: value } = await session(sid());
        return { sessionId: value.id, ...model(value), pending: value.pendingConfiguration ? model(obj(value.pendingConfiguration)) : null };
      }
      case "set_session_model": {
        const patch = modelPatch();
        if (!Object.values(patch).some((value) => value !== undefined)) return invalid("at least one model field is required");
        const result = await ipc<{ session: Session; queued?: boolean }>(IPC.invoke.sessionConfigure, sid(), { ...patch, deferUntilIdle: true, [CONNECTOR_MODEL_CONFIGURATION]: true });
        return { sessionId: sid(), status: result.queued ? "queued" : "completed", ...model(result.session), pending: result.session.pendingConfiguration ? model(obj(result.session.pendingConfiguration)) : null };
      }
      case "get_run_status": {
        const sessionId = sid();
        const runId = o("runId");
        const queueItemId = o("queueItemId");
        if (Boolean(runId) === Boolean(queueItemId)) return invalid("provide exactly one of runId and queueItemId");
        const host = requireHost();
        const agent = requireBridge().agentHost;
        if (queueItemId && !queueItemId.startsWith("queue:")) return invalid("invalid queueItemId");
        let status = await host.call<(Fields & { runId?: string; status: string }) | null>("session.connectorTurnStatus", { sessionId, runId, queueItemId });
        if (!status && queueItemId) {
          const rawId = queueItemId.slice("queue:".length);
          try {
            const item = agent.getTurn(rawId);
            if (item.sessionId !== sessionId) return fail("NOT_FOUND", "queue item not found in this session");
            const runtimeId = agent.runtimeTurnId(sessionId, rawId);
            if (runtimeId !== rawId) return call(tool, { sessionId, runId: runtimeId }, actorId, control);
            return { sessionId, queueItemId, runId: null, status: item.status, startedAt: item.startedAt, endedAt: item.endedAt, queuePosition: item.queuePosition };
          } catch (error) {
            if ((error as { code?: string }).code !== "NOT_FOUND") throw error;
          }
          // The dispatcher may have persisted the receipt since the first read.
          status = await host.call("session.connectorTurnStatus", { sessionId, queueItemId });
        }
        if (!status) return fail("NOT_FOUND", "run not found in this session");
        if (status.status !== "running" || !status.runId) return status;
        const snapshot = await agent.snapshotForDesktop(sessionId);
        const active = snapshot.activeTurn;
        if (!active || agent.runtimeTurnId(sessionId, active.id) !== status.runId) return status;
        const liveRunId = status.runId;
        const approvalCount = snapshot.pendingApprovals.filter((entry) => entry.turnId === active.id || entry.turnId === liveRunId).length;
        const inputCount = snapshot.pendingInputs.filter((entry) => entry.turnId === active.id || entry.turnId === liveRunId).length;
        return { ...status, status: approvalCount ? "waiting_approval" : inputCount ? "waiting_input" : active.status, pendingInputCount: inputCount, pendingApprovalCount: approvalCount };
      }
      case "list_queue": return { entries: requireBridge().queue.list(sid()).map(({ id, sessionId, content, position, createdAt }) => ({ queueItemId: connectorQueueKey(id), sessionId, status: "queued", runId: null, prompt: content, position, createdAt })) };
      case "list_subtasks": return requireHost().call("session.connectorSubtasks", { sessionId: sid(), limit: listLimit() });
      case "list_pending_inputs": return { inputs: requireBridge().agentHost.getPendingAsks(sid()) };
      case "list_pending_approvals": {
        const sessionId = sid();
        const { pendingApprovals } = await requireBridge().agentHost.snapshotForDesktop(sessionId);
        return { sessionId, approvals: pendingApprovals.map(({ id, kind, turnId, toolName, risk, expiresAt }) => ({ id, sessionId, kind, turnId, toolName, risk, expiresAt })) };
      }
      case "send_prompt": {
        const sessionId = sid();
        if (sessionId.startsWith("native-pi:")) return fail("UNSUPPORTED", "native sessions have no host turn ID");
        const result = await invoke<{ turnId?: string; accepted?: boolean }>("agent/prompt", { sessionId, content: s("prompt", 200_000) });
        if (result.accepted !== true || !result.turnId) return fail("NOT_ACCEPTED", "prompt was not accepted");
        return { status: "accepted", sessionId, runId: result.turnId };
      }
      case "enqueue_prompt": {
        const sessionId = sid();
        const key = o("idempotencyKey");
        const result = await ipc<{ id: string }>(IPC.invoke.agentQueuePush, { sessionId, content: s("prompt", 200_000), idempotencyKey: `connector:${key ? digest(JSON.stringify([actorId, key])) : randomUUID()}` });
        return { status: "queued", sessionId, queueItemId: connectorQueueKey(result.id), runId: null };
      }
      case "send_queue_item_now": {
        const sessionId = sid();
        const runId = s("runId");
        const queueItemId = s("queueItemId");
        if (sessionId.startsWith("native-pi:")) return fail("UNSUPPORTED", "native sessions have no host turn ID");
        const queuedTurnId = queueEntry(sessionId).id;
        const result = await ipc<{ accepted: boolean; turnId: string }>(IPC.invoke.agentQueueSteer, { sessionId, queuedTurnId, expectedTurnId: runId });
        if (!result.accepted || result.turnId !== runId) return fail("CONFLICT", "the target run did not accept the queue item");
        return { status: "accepted", sessionId, queueItemId, runId: result.turnId };
      }
      case "update_queue_item": {
        const id = queueEntry(sid()).id;
        const direction = s("direction");
        if (direction !== "up" && direction !== "down") return invalid("direction must be up or down");
        return ipc(IPC.invoke.agentQueueReorder, { turnId: id, direction });
      }
      case "cancel_queue_item": {
        const sessionId = sid();
        const queueItemId = s("queueItemId");
        const host = requireHost();
        await ipc(IPC.invoke.agentQueueRemove, { turnId: queueEntry(sessionId).id });
        await host.call("session.connectorQueueTerminal", { sessionId, queueItemId, status: "canceled" });
        return { status: "completed", sessionId, queueItemId };
      }
      case "answer_question": {
        const answers = input.answers;
        if (!Array.isArray(answers) || !answers.every((answer) => answer === null || (Array.isArray(answer) && answer.every((item) => typeof item === "string")))) {
          return invalid("answers must contain string arrays or null");
        }
        return ipc(IPC.invoke.askToolResolve, { sessionId: sid(), requestId: s("requestId"), answers });
      }
      case "stop_run": case "abort_run": {
        const sessionId = sid();
        const runId = s("runId");
        const receipt = await ipc<{ requested?: boolean; aborted?: boolean; ok?: boolean }>(tool === "stop_run" ? IPC.invoke.agentStop : IPC.invoke.agentAbort, { sessionId, turnId: runId });
        const accepted = tool === "stop_run" ? receipt.requested === true : receipt.aborted === true || receipt.ok === true;
        if (!accepted) return fail("CONFLICT", "run is no longer active in this session");
        return { status: "accepted", sessionId, runId };
      }
      case "list_work_updates": {
        const readTime = (name: string) => {
          const text = s(name);
          const format = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/;
          const time = Date.parse(text);
          return format.test(text) && Number.isSafeInteger(time) ? time : invalid(`${name} must be an absolute timestamp`);
        };
        const start = readTime("start");
        const end = readTime("end");
        if (start >= end) return invalid("end must be after start");
        const sessionId = o("sessionId");
        const projectId = o("projectId");
        const numericProjectId = projectId ? (await project(projectId)).id : undefined;
        const scope = digest(JSON.stringify([start, end, sessionId ?? null, projectId ?? null]));
        const cursor = o("cursor", 2048);
        let after: unknown;
        if (cursor) {
          try {
            const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
            if (!Array.isArray(value) || value.length !== 4 || value[0] !== scope || !Number.isSafeInteger(value[1]) || value[1] < start || value[1] >= end || typeof value[2] !== "string" || !Number.isSafeInteger(value[3])) return invalid("invalid cursor");
            after = value.slice(1);
          } catch { return invalid("invalid cursor"); }
        }
        const result = await requireHost().call<{ items: Fields[]; after: [number, string, number] | null; hasMore: boolean; partial: boolean; coverage: string }>("session.connectorWorkUpdates", { start, end, sessionId, projectId: numericProjectId, after, limit: listLimit() });
        return { items: result.items, hasMore: result.hasMore, partial: result.partial, coverage: result.coverage, nextCursor: result.after ? Buffer.from(JSON.stringify([scope, ...result.after])).toString("base64url") : null };
      }
      default: return fail("NOT_FOUND", "connector tool not found");
    }
  }

  return async (request: McpControlInvokeInput, control: McpControlController): Promise<unknown> => {
    if (request.source !== "plugin" || request.pluginContext?.pluginId !== REMOTE_CONNECTOR_PLUGIN_ID) return fail("PERMISSION_DENIED", "connector plugin required");
    const args = request.args ?? [];
    if (request.operation !== "connector/call") return credentials(request.operation, args);
    if (args.length !== 3) return invalid("connector/call requires toolName, input, and actorId");
    const tool = str(args[0], "toolName");
    const input = obj(args[1]);
    const actor = str(args[2], "actorId");
    const run = async () => {
      try {
        const result = await call(tool, input, actor, control);
        if (["list_workspace_files", "read_workspace_file", "read_project_files", "edit_project_files"].includes(tool)) return result;
        return publicValue(stripSecretMaterial(result));
      }
      catch (error) {
        const value = error as { data?: { errorCode?: string }; errorCode?: string; code?: string; message?: string };
        return fail(value?.data?.errorCode ?? value?.errorCode ?? value?.code ?? "INTERNAL", publicText(value?.message ?? "connector operation failed"));
      }
    };
    if (!["create_session", "create_temporary_session", "send_prompt", "enqueue_prompt"].includes(tool) || input.idempotencyKey === undefined) return run();
    const key = JSON.stringify([actor, tool, str(input.idempotencyKey, "idempotencyKey")]);
    const fingerprint = digest(JSON.stringify(canonical(input)));
    return durableCall(digest(key), fingerprint, run);
  };
}
