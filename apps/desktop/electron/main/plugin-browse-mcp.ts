import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpServerClient, type McpServerClientOptions } from "./plugin-mcp";

type Lease = { leaseId: string; port: number; client?: McpServerClient };
type Binding = { browserId: string | null };

function validBrowserId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{16,80}$/.test(value);
}

function invalid(): never {
  throw Object.assign(new Error("浏览器路由参数无效"), { code: "INVALID_PARAMS" });
}

/** 绑定跨重启保留；Relay 与客户端只属于本次插件进程。 */
export class BrowseMcpRoutes {
  private readonly leases = new Map<string, Lease>();
  private bindings?: Map<string, Binding>;
  private readonly dataDir: string;
  private readonly file: string;
  private closed = false;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
    this.file = join(dataDir, "browse-bindings.json");
  }

  private sessions(): Map<string, Binding> {
    if (this.bindings) return this.bindings;
    const bindings = new Map<string, Binding>();
    // 只有文件不存在才视为未绑定；读取失败或内容损坏不能隐式改用本机。
    let saved: unknown;
    try {
      saved = JSON.parse(readFileSync(this.file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      saved = {};
    }
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error("浏览器绑定文件损坏");
    for (const [sessionId, browserId] of Object.entries(saved)) {
      if (browserId !== null && !validBrowserId(browserId)) throw new Error("浏览器绑定文件损坏");
      bindings.set(sessionId, { browserId });
    }
    this.bindings = bindings;
    return bindings;
  }

  handle(input: unknown) {
    if (!input || typeof input !== "object") invalid();
    const { action, browserId, sessionId, automatic, leaseId, port } = input as Record<string, unknown>;
    if (action === "get" || action === "bind") {
      if (typeof sessionId !== "string" || !sessionId.trim()) invalid();
      const sessions = this.sessions();
      const current = sessions.get(sessionId);
      if (action === "bind") {
        if (browserId !== null && !validBrowserId(browserId)) invalid();
        if (automatic !== undefined && typeof automatic !== "boolean") invalid();
        if ((!automatic || !current) && current?.browserId !== browserId) {
          const saved = Object.fromEntries([...sessions].map(([id, binding]) => [id, binding.browserId]));
          mkdirSync(this.dataDir, { recursive: true });
          writeFileSync(`${this.file}.tmp`, JSON.stringify({ ...saved, [sessionId]: browserId }));
          renameSync(`${this.file}.tmp`, this.file);
          sessions.set(sessionId, { browserId });
        }
      }
      const binding = sessions.get(sessionId);
      return { browserId: binding?.browserId ?? null, bound: !!binding };
    }
    if (!validBrowserId(browserId) || typeof leaseId !== "string" ||
        !/^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i.test(leaseId)) invalid();
    const previous = this.leases.get(browserId);
    if (action === "online") {
      if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) invalid();
      if (previous?.leaseId === leaseId) {
        if (previous.port !== port) invalid();
      } else {
        this.leases.set(browserId, { leaseId, port });
        previous?.client?.close();
      }
    } else if (action === "offline") {
      if (previous?.leaseId === leaseId) {
        this.leases.delete(browserId);
        previous.client?.close();
      }
    } else invalid();
    return { ok: true };
  }

  async call(sessionId: string, local: McpServerClient, options: McpServerClientOptions,
    name: string, args: unknown, signal?: AbortSignal, beforeDispatch?: () => void) {
    if (this.closed) throw new Error("浏览器路由已关闭");
    const sessions = this.sessions();
    const binding = sessions.get(sessionId);
    let client = local;
    if (binding?.browserId) {
      const lease = this.leases.get(binding.browserId);
      if (!lease) throw Object.assign(new Error("会话绑定的远程浏览器已离线"), { code: "UNAVAILABLE" });
      client = lease.client ??= new McpServerClient({
        ...options,
        values: {
          ...options.values,
          OPENCODE_BROWSER_PORT: String(lease.port),
          OPENCODE_BROWSER_HOME: join(this.dataDir, "remote-browse", lease.leaseId),
          OPENCODE_BROWSER_TOOLS: "all",
          OPENCODE_BROWSER_AUTOSTART: "0",
        },
      });
    }
    // 握手期间改绑（包括切走再切回）则取消；换租约由 client.close() 中止旧调用。
    return client.callTool(name, args, signal, () => {
      if (this.closed || sessions.get(sessionId) !== binding) throw new Error("会话浏览器已切换，操作已取消");
      beforeDispatch?.();
    });
  }

  close(): void {
    this.closed = true;
    for (const lease of this.leases.values()) lease.client?.close();
    this.leases.clear();
  }
}
