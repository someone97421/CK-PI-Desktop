import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { decodeBinaryStorage, encodeBinaryStorage } from "@pi-desktop/host-runtime";
import { ErrorCodes, type UiMessage } from "@pi-desktop/shared";
import type { HostProcess } from "./host-process";

export type PendingVoice = { messageId: string; ref: string; voiceTranscript: { text: string; source: "native" } };

type MessageAppend = {
  key: string;
  sessionId: string;
  message?: UiMessage;
  usage?: unknown;
  voice?: PendingVoice;
  turnId?: string;
};

type OutboxLogger = (level: "warn" | "error", message: string, data?: unknown) => void;
type OutboxOptions = { now?: () => number; onSteeringAppendSettled?: (sessionId: string) => void };
type AppendRetry = { attempts: number; nextAttemptAt: number; host: HostProcess; scheduled?: boolean };

const MAX_ENTRIES = 1024;
const MAX_TRANSIENT_ATTEMPTS = 5;
const RETRY_BACKOFF_MS = 5_000;
const MAX_RETRY_BACKOFF_MS = 60_000;

function displayText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const marker = "\n[truncated for display]".slice(0, limit);
  const end = limit - marker.length;
  return text.slice(0, (text.codePointAt(end - 1) ?? 0) > 0xffff ? end - 1 : end) + marker;
}

/**
 * Keeps transcript appends away from a dead host pipe. The file is an
 * application-owned outbox, while SQLite remains exclusively host-owned.
 * Message ids make replay idempotent after a host restart.
 */
export class PersistenceOutbox {
  private readonly path: string;
  private readonly tempPath: string;
  private readonly logger: OutboxLogger;
  private readonly now: () => number;
  private readonly onSteeringAppendSettled?: OutboxOptions["onSteeringAppendSettled"];
  private readonly retries = new WeakMap<MessageAppend, AppendRetry>();
  private readonly confirmed = new WeakSet<MessageAppend>();
  private entries: MessageAppend[] = [];
  private readonly flushing = new Map<string, Promise<void>>();
  private readonly mutationDrains = new Map<string, number>();
  private persistChain = Promise.resolve();
  private readonly mutations = new Map<string, Promise<void>>();
  private readonly loaded: Promise<void>;
  private onMessagePersisted?: (sessionId: string, entry: MessageAppend) => Promise<void> | void;

  constructor(dataDir: string, logger: OutboxLogger, options: OutboxOptions = {}) {
    this.path = join(dataDir, "session-message-outbox.json");
    this.tempPath = `${this.path}.tmp`;
    this.logger = logger;
    this.now = options.now ?? Date.now;
    this.onSteeringAppendSettled = options.onSteeringAppendSettled;
    this.loaded = this.load();
    // Observe startup failures immediately while preserving rejection for every caller.
    void this.loaded.catch((error: unknown) => {
      this.logger("error", "session persistence outbox recovery failed", String(error));
    });
  }

  setOnMessagePersisted(callback?: (sessionId: string, entry: MessageAppend) => Promise<void> | void): void {
    this.onMessagePersisted = callback;
  }
  enqueue(entry: MessageAppend, getHost: () => HostProcess | null): Promise<void> {
    return this.queueMutation(entry.sessionId, () => this.enqueueEntry(entry, getHost));
  }

  // 同一会话的入队、删除与历史修改串行。跨会话只共享磁盘原子写，不互等 Host 回执。
  private queueMutation(sessionId: string, action: () => Promise<void>): Promise<void> {
    const mutation = (this.mutations.get(sessionId) ?? this.loaded).then(action);
    const settled = mutation.catch(() => undefined);
    this.mutations.set(sessionId, settled);
    void settled.then(() => {
      if (this.mutations.get(sessionId) === settled) this.mutations.delete(sessionId);
    });
    return mutation;
  }

  async hasPendingMessage(sessionId: string, messageId: string): Promise<boolean> {
    await (this.mutations.get(sessionId) ?? this.loaded);
    return this.entries.some(entry => entry.sessionId === sessionId && entry.message?.id === messageId);
  }

  async enqueueAndConfirm(entry: MessageAppend, getHost: () => HostProcess | null): Promise<void> {
    await this.enqueue(entry, getHost);
    await this.flushSession(entry.sessionId, getHost);
    // 只认宿主实际插入的这条消息；断线、重复 ID 或仅写入磁盘均不算投递成功。
    if (!this.confirmed.has(entry)) throw new Error("Steering transcript append not confirmed");
  }

  private async enqueueEntry(
    entry: MessageAppend,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    await this.loaded;
    const existing = this.entries.findIndex((item) => item.sessionId === entry.sessionId && item.key === entry.key);
    if (existing >= 0) this.entries[existing] = entry;
    else {
      if (this.entries.length >= MAX_ENTRIES) await this.flushWithin(getHost, RETRY_BACKOFF_MS);
      if (this.entries.length >= MAX_ENTRIES) {
        this.logger("error", "session persistence outbox is full", {
          key: entry.key,
          sessionId: entry.sessionId,
          size: this.entries.length,
          max: MAX_ENTRIES,
        });
        throw new Error("session persistence outbox is full");
      }
      this.entries.push(entry);
    }
    await this.persist();
    void this.flushSession(entry.sessionId, getHost).catch((error) => {
      this.logger("error", "session persistence flush failed", { sessionId: entry.sessionId, data: String(error) });
    });
  }

  async flush(getHost: () => HostProcess | null, requestTimeoutMs?: number): Promise<void> {
    await this.loaded;
    const sessions = new Set([...this.flushing.keys(), ...this.entries.map((entry) => entry.sessionId)]);
    await Promise.all([...sessions].map((id) => this.flushSession(id, getHost, requestTimeoutMs)));
  }

  async flushSession(sessionId: string, getHost: () => HostProcess | null, requestTimeoutMs?: number): Promise<void> {
    await this.loaded;
    const active = this.flushing.get(sessionId);
    if (active) return active;
    const flush = this.flushLoop(sessionId, getHost, requestTimeoutMs).finally(() => {
      this.flushing.delete(sessionId);
    });
    this.flushing.set(sessionId, flush);
    return flush;
  }

  async settleSession(sessionId: string, getHost: () => HostProcess | null, timeoutMs = 5_000): Promise<void> {
    const drain = async () => {
      await (this.mutations.get(sessionId) ?? this.loaded);
      // 已在收尾的刷新可能没有看到最后一条回复；只补刷当前会话，不跳过退避。
      for (let pass = 0; pass < 2 && this.size(sessionId); pass++) await this.flushSession(sessionId, getHost);
    };
    await this.waitWithin(drain(), timeoutMs);
  }

  /** 只限制等待，不取消在途写入，也不把超时当作成功回执。 */
  async flushWithin(getHost: () => HostProcess | null, budgetMs: number, sessionId?: string): Promise<boolean> {
    const flush = sessionId === undefined ? this.flush(getHost) : this.flushSession(sessionId, getHost);
    return this.waitWithin(flush, budgetMs);
  }

  private async waitWithin(flush: Promise<void>, budgetMs: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        flush.then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), budgetMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Drop queued appends for a session that the user deleted so a later
   * host-side stub recreate cannot resurrect it (D318).
   */
  dropSession(sessionId: string): Promise<void> {
    return this.queueMutation(sessionId, async () => {
      await this.loaded;
      const next = this.entries.filter((entry) => entry.sessionId !== sessionId);
      if (next.length === this.entries.length) return;
      this.entries = next;
      await this.persist();
    });
  }

  /** 替换历史与入队串行；旧写入必须取得回执，失败时保留原队列。 */
  prepareSessionReplacement<T>(
    sessionId: string,
    getHost: () => HostProcess | null,
    replace: () => Promise<T>,
  ): Promise<T> {
    let result: T;
    this.mutationDrains.set(sessionId, (this.mutationDrains.get(sessionId) ?? 0) + 1);
    return this.queueMutation(sessionId, async () => {
      await this.flushSession(sessionId, getHost);
      if (this.entries.some((entry) => entry.sessionId === sessionId)) {
        throw Object.assign(new Error("会话仍有未成功保存的消息，暂时无法修改历史，请稍后重试"), {
          errorCode: ErrorCodes.HOST_UNAVAILABLE,
        });
      }
      result = await replace();
    }).then(() => result!).finally(() => {
      const remaining = (this.mutationDrains.get(sessionId) ?? 1) - 1;
      if (remaining) this.mutationDrains.set(sessionId, remaining);
      else this.mutationDrains.delete(sessionId);
    });
  }

  prepareSessionMutation(sessionId: string, getHost: () => HostProcess | null): Promise<void> {
    return this.prepareSessionReplacement(sessionId, getHost, async () => undefined);
  }

  size(sessionId?: string): number {
    return sessionId === undefined ? this.entries.length : this.entries.filter((entry) => entry.sessionId === sessionId).length;
  }

  /** 仅用于最新对话窗口，不能用这份投影作为持久化回执或历史修改依据。 */
  async pendingMessages(sessionId: string, contentLimit = 64 * 1024, voices?: PendingVoice[]): Promise<UiMessage[]> {
    await this.mutations.get(sessionId);
    await this.loaded;
    const rows: UiMessage[] = [];
    for (const { sessionId: id, message, voice } of this.entries) {
      if (id === sessionId && voice) voices?.push(voice);
      if (id !== sessionId || !message?.id || message.modelSystem || typeof message.content !== "string") continue;
      const { providerReplay: _replay, ...row } = message;
      row.content = displayText(row.content, contentLimit);
      if (row.thinking) row.thinking = displayText(row.thinking, contentLimit);
      for (const field of ["toolArgs", "toolResult"] as const) {
        const value = row[field];
        if (typeof value === "string") row[field] = displayText(value, contentLimit);
        else if (value && JSON.stringify(value).length > contentLimit) row[field] = { _truncated: true };
      }
      rows.push(row);
    }
    return rows;
  }

  private async flushLoop(sessionId: string, getHost: () => HostProcess | null, requestTimeoutMs?: number): Promise<void> {
    // 让行仅影响本次回放，不改动磁盘队列顺序。替换后的新快照可立即尝试。
    const deferred = new Set<MessageAppend>();
    for (;;) {
      const current = this.entries.find((item) => item.sessionId === sessionId && !deferred.has(item));
      if (!current) return;
      // 补充消息暂时让行时，依赖它的录音回填也必须留到下一次回放。
      const voiceMessageId = current.voice?.messageId;
      if (voiceMessageId && this.entries.some(item => item.sessionId === sessionId && item.message?.id === voiceMessageId)) {
        deferred.add(current);
        continue;
      }
      const currentHost = getHost();
      if (!currentHost || !currentHost.isAvailable()) return;
      const retry = this.retries.get(current);
      if (retry?.host === currentHost && retry.nextAttemptAt > this.now()) {
        this.scheduleSteeringRetry(current, retry, getHost);
        if (retry.attempts < MAX_TRANSIENT_ATTEMPTS) return;
        deferred.add(current);
        continue;
      }
      try {
        let result: { insertedUserMessageId?: string | null } | undefined;
        if (current.voice) {
          const { updated } = await currentHost.call<{ updated: boolean }>("session.updateVoiceTranscript", {
            sessionId: current.sessionId, ...current.voice,
          }, requestTimeoutMs);
          if (!updated) this.logger("warn", "未找到转写对应的录音", { messageId: current.voice.messageId });
        } else {
          result = await currentHost.call(current.usage ? "session.recordUsage" : "session.appendMessage", {
            sessionId: current.sessionId,
            ...(current.usage ? { usage: current.usage } : { message: current.message }),
            turnId: current.turnId,
          }, requestTimeoutMs);
        }
        if (current.message?.role === "user" && current.message.steering) {
          if (result?.insertedUserMessageId !== current.message.id) {
            this.logger("warn", "session persistence steering append not confirmed", { key: current.key });
            await this.removeEntry(current);
            continue;
          }
          this.confirmed.add(current);
        }
      } catch (error) {
        // 旧请求的失败不暂停并发替换或删除后留下的消息。
        if (!this.entries.includes(current)) continue;
        if (this.mutationDrains.has(current.sessionId)) {
          this.logger("warn", "session persistence mutation drain paused", {
            key: current.key,
            sessionId: current.sessionId,
            data: String(error),
          });
          return;
        }
        if (isDuplicateMessageIdError(error)) {
          if (current.message?.steering) {
            await this.removeEntry(current);
            continue;
          }
          this.logger("warn", "session persistence flush deferred duplicate message id", {
            key: current.key,
            data: String(error),
          });
          deferred.add(current);
          continue;
        }
        if (isPoisonMessageError(error)) {
          this.logger("warn", "session persistence flush deferred poisoned message", {
            key: current.key,
            data: String(error),
          });
          deferred.add(current);
          continue;
        }
        if (isForeignKeyError(error)) {
          this.logger("warn", "session persistence flush dropped orphaned message", {
            key: current.key,
            data: String(error),
          });
          await this.removeEntry(current);
          continue;
        }
        const retry = this.noteTransientFailure(current, currentHost);
        this.scheduleSteeringRetry(current, retry, getHost);
        this.logger("warn", "session persistence flush retry scheduled", {
          key: current.key,
          sessionId: current.sessionId,
          attempts: retry.attempts,
          deferred: retry.attempts >= MAX_TRANSIENT_ATTEMPTS,
          retryInMs: retry.nextAttemptAt - this.now(),
          data: String(error),
        });
        if (retry.attempts < MAX_TRANSIENT_ATTEMPTS) return;
        deferred.add(current);
        continue;
      }
      this.retries.delete(current);
      try {
        await this.onMessagePersisted?.(current.sessionId, current);
      } catch (callbackError) {
        this.logger("warn", "outbox onMessagePersisted callback failed", {
          sessionId: current.sessionId,
          data: String(callbackError),
        });
      }
      await this.removeEntry(current);
    }
  }

  // 引导消息会阻塞后续投递，不能依赖下一条消息触发重试。也要覆盖前一条回复正在退避的情况。
  private scheduleSteeringRetry(entry: MessageAppend, retry: AppendRetry, getHost: () => HostProcess | null): void {
    if (retry.scheduled || retry.attempts >= MAX_TRANSIENT_ATTEMPTS) return;
    const pending = () => this.entries.some(item => item.sessionId === entry.sessionId && item.message?.steering);
    if (!pending()) return;
    retry.scheduled = true;
    setTimeout(() => {
      retry.scheduled = false;
      if (this.retries.get(entry) !== retry || !this.entries.includes(entry) || !pending()) return;
      void this.flushSession(entry.sessionId, getHost).catch((error) => {
        this.logger("warn", "steering append retry failed", { sessionId: entry.sessionId, data: String(error) });
      });
    }, Math.max(1, retry.nextAttemptAt - this.now())).unref();
  }

  /** 重试状态只属于本次消息快照，新快照或新宿主立即重试。 */
  private noteTransientFailure(entry: MessageAppend, host: HostProcess): AppendRetry {
    const previous = this.retries.get(entry);
    const attempts = Math.min(
      (previous?.host === host ? previous.attempts : 0) + 1,
      MAX_TRANSIENT_ATTEMPTS,
    );
    const retry = {
      attempts,
      nextAttemptAt: this.now() + Math.min(RETRY_BACKOFF_MS * 2 ** (attempts - 1), MAX_RETRY_BACKOFF_MS),
      host,
    };
    this.retries.set(entry, retry);
    return retry;
  }

  /** 只移除已确认的那一版；其他会话出队可能已改变数组下标。 */
  private async removeEntry(current: MessageAppend): Promise<void> {
    const index = this.entries.indexOf(current);
    if (index === -1) return;
    this.entries.splice(index, 1);
    await this.persist();
    if (current.message?.steering) this.onSteeringAppendSettled?.(current.sessionId);
  }

  private async quarantineCorruptFile(path: string, error: unknown): Promise<void> {
    // Never reuse a fixed `.corrupt` name: a second corruption would rename
    // over the first quarantine and destroy its evidence (#2284 review).
    // Timestamp the quarantine and fall back to incrementing suffixes. `link`
    // is refuse-if-exists, so concurrent loads can never silently overwrite
    // one another the way `rename` onto an existing target would.
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, "-");
    for (let attempt = 0; attempt < 1000; attempt++) {
      const quarantinePath = attempt === 0 ? `${path}.corrupt.${stamp}` : `${path}.corrupt.${stamp}.${attempt}`;
      try {
        await link(path, quarantinePath);
      } catch (linkError: unknown) {
        const code = linkError instanceof Error && "code" in linkError ? String(linkError.code) : "";
        if (code === "EEXIST") continue;
        if (code === "ENOENT") {
          // The original vanished between the read and the link — almost
          // always a concurrent load that already quarantined (or removed)
          // it. There are no un-backed-up bytes left to protect, so an empty
          // queue cannot overwrite anything.
          this.logger(
            "warn",
            "session persistence outbox corrupt file vanished before quarantine; nothing to protect, starting with an empty queue",
            { file: path, data: String(linkError) },
          );
          return;
        }
        // Fail closed: the corrupted bytes are still in place but could not be
        // backed up (e.g. EISDIR/EACCES). Continuing here would boot with an
        // empty queue and the next persist would overwrite the un-backed-up
        // file. Surface the original parse error so the boot fails exactly
        // like before the resilient-load change and nothing is written over it.
        this.logger(
          "error",
          "session persistence outbox corrupt file could not be quarantined; failing boot to protect the original bytes",
          { file: path, quarantinePath, data: String(linkError) },
        );
        throw error;
      }
      // The corrupted bytes are now duplicated into the quarantine; only then
      // remove the original so the app can start writing a fresh queue.
      try {
        await unlink(path);
      } catch (unlinkError: unknown) {
        this.logger(
          "warn",
          "session persistence outbox corrupt file quarantined but the original could not be removed",
          { file: path, quarantinePath, data: String(unlinkError) },
        );
      }
      this.logger("warn", "session persistence outbox corrupt file quarantined, starting with an empty queue", {
        file: quarantinePath,
        data: String(error),
      });
      return;
    }
    throw error;
  }

  private async load(): Promise<void> {
    try {
      const raw = await readFile(this.path, "utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (parseError: unknown) {
        // A 0-byte or torn write (e.g. the process is force-killed between
        // truncate and write) is recoverable data loss, not a boot failure:
        // quarantining the file and starting with an empty queue lets the
        // backend boot instead of failing every launch (#2272).
        await this.quarantineCorruptFile(this.path, parseError);
        return;
      }
      if (!Array.isArray(parsed)) throw new Error("Invalid session persistence outbox: expected an array");
      this.entries = parsed.map(decodeAppend);
    } catch (error: unknown) {
      if (!isMissingFile(error)) {
        this.logger("warn", "session persistence outbox load failed", String(error));
        throw error;
      }
    }
  }

  private async persist(): Promise<void> {
    const write = this.persistChain.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(this.tempPath, `${JSON.stringify(this.entries.map(encodeBinaryStorage))}\n`, "utf8");
      await rename(this.tempPath, this.path);
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }
}

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

/**
 * The host will reject this message on every retry. Match the host-core
 * provenance prefix in the JSON-RPC message body (append maps those failures
 * as INTERNAL). Do not treat PLUGIN_PERMISSION_DENIED or schema
 * INVALID_PARAMS as poison — those are a different surface, and serde
 * failures do not even put INVALID_PARAMS in the message text. A request
 * exceeding the transport's existing size limit also cannot succeed on retry.
 * 注意：判为 poison 也只是延后隔离，不得视为成功、不得调成功回执、
 * 不得丢弃消息。
 */
function isPoisonMessageError(error: unknown): boolean {
  return /(?<![A-Z_])PERMISSION_DENIED:|request line exceeds 64 MiB/i.test(String(error));
}

/**
 * The parent row (session or turn) no longer exists. This happens after a
 * sidecar or host-core crash where the parent was deleted or never committed.
 * Retrying is pointless — the FK will never be satisfied.
 */
function isForeignKeyError(error: unknown): boolean {
  return /FOREIGN KEY constraint failed/i.test(String(error));
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function decodeAppend(value: unknown): MessageAppend {
  const entry = decodeBinaryStorage(value);
  if (!entry || typeof entry !== "object" ||
      !("key" in entry) || typeof entry.key !== "string" ||
      !("sessionId" in entry) || typeof entry.sessionId !== "string" ||
      !("message" in entry || "voice" in entry || ("usage" in entry && "turnId" in entry && typeof entry.turnId === "string"))) {
    throw new Error("Invalid session persistence outbox entry");
  }
  return entry as MessageAppend;
}
