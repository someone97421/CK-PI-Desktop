import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import { type MessageUsage, type UiMessage } from "@pi-desktop/shared";

import type { HostRpc } from "./host-ports.js";

export type TurnPersistenceLogger = (
  level: "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) => void;

export type MessageAppend = {
  sessionId: string;
  message?: UiMessage;
  usage?: MessageUsage;
  turnId?: string;
};

export type MessageAppendOptions = {
  /** 引导消息必须确认本次插入，不能把同 ID 的历史记录当作回执。 */
  duplicateIsSuccess?: boolean;
};

type StoredMessageAppend = MessageAppend & { key: string };

type HostAvailability = HostRpc & { isAvailable?(): boolean };

/** Bounded backoff between retries while host-core or its database recovers. */
const RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 4_000, 8_000] as const;

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

/** The session or turn was deleted while this row was queued; its parent cannot return. */
function isForeignKeyError(error: unknown): boolean {
  return /FOREIGN KEY constraint failed/i.test(String(error));
}

/**
 * Durable transcript appends for the headless Host. Rows of one session are
 * written in order. A row is removed only after host-core acknowledges it (or
 * reports that the same message id is already present); write failures keep it
 * in the queue for retry and, when a persistence path is configured, for the
 * next `pi-host` start. The desktop has its own file-backed outbox and does
 * not share this process-local implementation.
 */
export class TurnPersistence {
  private readonly chains = new Map<string, Promise<boolean>>();
  private readonly entries: StoredMessageAppend[];
  private readonly persistencePath?: string;
  private readonly disposeWaiters = new Set<() => void>();
  private persistChain = Promise.resolve();
  private queueWritable = true;
  private disposed = false;

  constructor(
    private readonly deps: {
      getHost: () => HostAvailability | null;
      log: TurnPersistenceLogger;
      sleep?: (ms: number) => Promise<void>;
      /** Durable queue location, normally inside the pi-host data directory. */
      persistencePath?: string;
    },
  ) {
    this.persistencePath = deps.persistencePath;
    // 首次同步查询待写消息时也必须看得到磁盘中的旧记录。
    this.entries = this.load();
    for (const entry of this.entries) void this.enqueue(entry, false);
  }

  /** Number of appends not yet acknowledged by host-core. */
  size(): number {
    return this.entries.length;
  }

  hasPendingMessage(sessionId: string, messageId: string): boolean {
    return this.entries.some((entry) => entry.sessionId === sessionId && entry.message?.id === messageId);
  }

  append(entry: MessageAppend, options: MessageAppendOptions = {}): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const stored = { ...entry, key: randomUUID() };
    this.entries.push(stored);
    return this.enqueue(stored, true, options);
  }

  /** Wait until every queued append has landed or shutdown has retained it. */
  async flush(): Promise<void> {
    await Promise.all([...this.chains.values()]);
  }

  dispose(): void {
    this.disposed = true;
    for (const release of this.disposeWaiters) release();
    this.disposeWaiters.clear();
  }

  private enqueue(entry: StoredMessageAppend, persist: boolean, options: MessageAppendOptions = {}): Promise<boolean> {
    const previous = this.chains.get(entry.sessionId) ?? Promise.resolve(true);
    const run = previous
      .then(async () => {
        if (persist) {
          try {
            await this.persist();
          } catch (error) {
            // The in-memory queue still retries this process; a persistence
            // failure is reported instead of making the event fire-and-forget.
            this.deps.log("error", "transcript queue persistence failed", {
              sessionId: entry.sessionId,
              messageId: entry.message?.id,
              error: String(error),
            });
          }
        }
        return this.write(entry, options);
      })
      .finally(() => {
        if (this.chains.get(entry.sessionId) === run) this.chains.delete(entry.sessionId);
      });
    this.chains.set(entry.sessionId, run);
    return run;
  }

  private async write(entry: StoredMessageAppend, options: MessageAppendOptions): Promise<boolean> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.disposed) return false;
      const host = this.deps.getHost();
      if (host && (host.isAvailable?.() ?? true)) {
        try {
          const receipt = await host.call<{ insertedUserMessageId?: string | null }>(entry.usage ? "session.recordUsage" : "session.appendMessage", {
            sessionId: entry.sessionId,
            ...(entry.usage ? { usage: entry.usage } : { message: entry.message }),
            ...(entry.turnId ? { turnId: entry.turnId } : {}),
          });
          await this.remove(entry);
          if (options.duplicateIsSuccess === false && (!entry.message || receipt?.insertedUserMessageId !== entry.message.id)) {
            this.deps.log("warn", "transcript append did not insert steering message", {
              sessionId: entry.sessionId,
              messageId: entry.message?.id,
              insertedUserMessageId: receipt?.insertedUserMessageId ?? null,
            });
            return false;
          }
          return true;
        } catch (error) {
          const duplicate = isDuplicateMessageIdError(error);
          if (duplicate || isForeignKeyError(error)) {
            await this.remove(entry);
            if (duplicate && options.duplicateIsSuccess === false) {
              this.deps.log("warn", "transcript append duplicate message id", {
                sessionId: entry.sessionId,
                messageId: entry.message?.id,
              });
            }
            return duplicate && options.duplicateIsSuccess !== false;
          }
          // A database error (for example a full disk) must not drop a tool
          // result that the user already saw. Keep the row and retry until it
          // lands or this process is shut down; the durable queue survives the
          // latter when the data directory itself is writable.
          this.deps.log("warn", "transcript append retry scheduled", {
            sessionId: entry.sessionId,
            messageId: entry.message?.id,
            attempt: attempt + 1,
            error: String(error),
          });
        }
      }
      await this.sleep(RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)]);
    }
  }

  private async remove(entry: StoredMessageAppend): Promise<void> {
    const index = this.entries.indexOf(entry);
    if (index >= 0) this.entries.splice(index, 1);
    try {
      await this.persist();
    } catch (error) {
      // A stale persisted row is replayed once and acknowledged as a
      // duplicate; that is safer than losing an unacknowledged row.
      this.deps.log("warn", "transcript queue acknowledgement persistence failed", {
        sessionId: entry.sessionId,
        messageId: entry.message?.id,
        error: String(error),
      });
    }
  }

  private load(): StoredMessageAppend[] {
    if (!this.persistencePath) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.persistencePath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
        this.queueWritable = false;
        this.deps.log("warn", "transcript queue load failed", { error: String(error) });
      }
      return [];
    }
    const entries: StoredMessageAppend[] = [];
    if (Array.isArray(parsed)) {
      for (const value of parsed) {
        const entry = value as Partial<StoredMessageAppend> | null;
        if (!entry || typeof entry !== "object" || typeof entry.sessionId !== "string" || !entry.sessionId
            || !("message" in entry || "usage" in entry)) {
          this.queueWritable = false;
          this.deps.log("warn", "transcript queue contains an invalid entry", {});
          return [];
        }
        entries.push({
          sessionId: entry.sessionId,
          ...(entry.message !== undefined ? { message: entry.message } : {}),
          ...(entry.usage !== undefined ? { usage: entry.usage } : {}),
          ...(entry.turnId !== undefined ? { turnId: entry.turnId } : {}),
          key: typeof entry.key === "string" ? entry.key : randomUUID(),
        });
      }
      return entries;
    }
    this.queueWritable = false;
    this.deps.log("warn", "transcript queue has an invalid shape", {});
    return [];
  }

  private async persist(): Promise<void> {
    if (!this.persistencePath) return;
    if (!this.queueWritable) throw new Error("the existing transcript queue could not be read safely");
    const path = this.persistencePath;
    const payload = `${JSON.stringify(this.entries)}\n`;
    const write = this.persistChain.then(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const temporary = `${path}.${randomUUID()}.tmp`;
      await writeFile(temporary, payload, { encoding: "utf8", mode: 0o600 });
      await rename(temporary, path);
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }

  private async sleep(ms: number): Promise<void> {
    if (this.disposed) return;
    let release = () => undefined;
    const interrupted = new Promise<void>((resolve) => {
      release = () => {
        this.disposeWaiters.delete(release);
        resolve();
      };
      this.disposeWaiters.add(release);
    });
    try {
      await Promise.race([(this.deps.sleep ?? defaultSleep)(ms), interrupted]);
    } finally {
      this.disposeWaiters.delete(release);
    }
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
