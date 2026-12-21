import { addUsage, summarizeUsageByModel, withUsageIdentity, type AgentEventEnvelope, type MessageTask, type MessageUsage, type TaskStatus, type UiMessage } from "@pi-desktop/shared";

type TaskRecord = {
  sessionId: string;
  summary: MessageTask;
  root?: UiMessage;
  main: Map<string, MessageUsage | undefined>;
  children: Map<string, MessageUsage | undefined>;
  childReceipts: Map<number, MessageUsage>;
  operations: Map<string, MessageUsage>;
  delegated: boolean;
  finalCandidate?: UiMessage;
  snapshot?: MessageTask;
  fullUsage?: MessageUsage;
};
type Publisher = (sessionId: string, turnId: string, message: UiMessage, echo: boolean, final?: UiMessage) => Promise<void>;

// MCP 一次派单的文本片段共用终态回执，不能按消息 ID 分别记账。
function mcpChildKey(parent: string | undefined, provider: string | undefined) {
  return parent && provider?.startsWith("mcp:") ? `mcp:${parent}` : undefined;
}

/** 任务摘要只服务于展示；不新增模型消息，也不改变运行时取消语义。 */
export class TaskTranscript {
  private readonly records = new Map<string, TaskRecord>();
  private readonly echoes = new WeakSet<UiMessage>();
  private publisher: Publisher = async () => undefined;
  private readonly dirty = new Set<TaskRecord>();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelay = 1_000;

  constructor(private readonly activeTurns: Map<string, string>) {}
  setPublisher(publisher: Publisher): void { this.publisher = publisher; }
  private key(sessionId: string, turnId: string): string { return JSON.stringify([sessionId, turnId]); }

  private snapshot(record: TaskRecord): MessageTask {
    if (record.snapshot && record.snapshot.revision === record.summary.revision) return record.snapshot;
    // 分层合并使每条用量只参与对数次合并，避免逐项累加时反复复制整个账本。
    const sum = (values: Iterable<MessageUsage | undefined>) => {
      let level = [...values].filter((value): value is MessageUsage => Boolean(value));
      // 含旧版无归属用量或汇总余量时，保持原有合并顺序与成本语义。
      if (level.some(value => !value.operationId || value.aggregation === "aggregate" || value.operations?.length)) {
        let total: MessageUsage | undefined;
        for (const value of level) total = addUsage(total, value);
        return total;
      }
      while (level.length > 1) {
        const next: MessageUsage[] = [];
        for (let i = 0; i < level.length; i += 2) {
          next.push(addUsage(level[i], level[i + 1])!);
        }
        level = next;
      }
      return level[0];
    };
    const main = sum(record.main.values());
    const rawChildren = sum(record.children.values());
    const receiptChildren = sum(record.childReceipts.values());
    // 汇总回执与逐条子代理消息是同一批用量的两种证据，不能相加。
    const children = (receiptChildren?.totalTokens ?? 0) > (rawChildren?.totalTokens ?? 0)
      ? receiptChildren : rawChildren;
    const streamed = sum(record.operations.values());
    const combined = children ? addUsage(main, children) : main;
    // 物理请求事件按 operationId 去重合并，补齐压缩、重试与子代理真实模型归属。
    record.fullUsage = streamed ? addUsage(combined, streamed) : combined;
    // 展示摘要只携带汇总数值与按模型汇总；完整账本通过 usage() 交给回合结算保存。
    const { operations: _operations, ...usage } = record.fullUsage ?? {};
    const usageByModel = summarizeUsageByModel(record.fullUsage);
    record.snapshot = {
      ...record.summary,
      usage: record.fullUsage ? usage as MessageUsage : undefined,
      ...(usageByModel?.length ? { usageByModel } : {}),
      usageIncomplete: record.summary.status === "aborted" || record.summary.status === "failed"
        || !record.fullUsage || [...record.main.values()].some((value) => !value)
        || [...record.children.values()].some((value) => !value)
        || (record.delegated && !children && !streamed),
    };
    return record.snapshot;
  }

  private async publish(record: TaskRecord, echo = true): Promise<void> {
    if (!record.root) return;
    const message = { ...record.root, taskId: record.summary.id, task: this.snapshot(record) };
    record.root = message;
    this.echoes.add(message);
    this.dirty.add(record);
    try {
      // 只在完成通知中附带一次最终正文；持久化与插件事件仍以任务根为主消息。
      const final = record.summary.finalMessageId ? record.finalCandidate : undefined;
      await this.publisher(record.sessionId, record.summary.id, message, echo, final);
      if (record.root === message) this.dirty.delete(record);
      if (!this.dirty.size) this.retryDelay = 1_000;
    } catch (error) {
      if (!this.retryTimer) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          void this.flush().catch(() => undefined);
        }, this.retryDelay);
        this.retryTimer.unref();
        this.retryDelay = Math.min(30_000, this.retryDelay * 2);
      }
      throw error;
    }
  }

  async flush(): Promise<void> {
    await Promise.all([...this.dirty].map((record) => this.publish(record, false)));
  }

  /** 在原始 envelope 上补字段，使实时转发与随后落盘看到同一归属。 */
  observe(envelope: AgentEventEnvelope): void {
    const event = envelope.event;
    if (event.type === "message_end" && event.taskSummary) return;
    const messageEvent = "message" in event ? event : undefined;
    const message = messageEvent?.message;
    if (message && this.echoes.has(message)) return;
    const turnId = envelope.turnId ?? (event.type === "status" ? event.status.currentTurnId : undefined) ?? message?.taskId;
    if (!turnId) return;
    const key = this.key(envelope.sessionId, turnId);
    let record = this.records.get(key);
    if (!record && this.activeTurns.get(envelope.sessionId) === turnId) {
      record = {
        sessionId: envelope.sessionId,
        summary: { id: turnId, revision: 0, status: "running", usageIncomplete: true },
        main: new Map(), children: new Map(), childReceipts: new Map(), operations: new Map(), delegated: false,
      };
      this.records.set(key, record);
      // 留少量已结束记录接收迟到用量，避免长期保留无限用户内容。
      if (this.records.size > 128) {
        for (const [oldKey, old] of this.records) {
          if (old.summary.status !== "running" && !this.dirty.has(old)) this.records.delete(oldKey);
          if (this.records.size <= 128) break;
        }
      }
    }
    if (!record) {
      if (message && messageEvent) messageEvent.message = { ...message, taskId: turnId };
      return;
    }
    const child = Boolean(envelope.parentToolCallId || message?.parentToolCallId);
    let changed = false;
    const timing = event.type === "status" && !child && record.summary.status === "running"
      && (!event.status.currentTurnId || event.status.currentTurnId === turnId)
      ? event.status.runTiming : undefined;
    const previousTiming = record.summary.runTiming;
    const timingChanged = Boolean(timing && (!previousTiming
      || timing.startedAt !== previousTiming.startedAt || timing.pausedMs !== previousTiming.pausedMs
      || timing.pausedAt !== previousTiming.pausedAt || timing.endedAt !== previousTiming.endedAt));
    if (timingChanged) {
      record.summary = { ...record.summary, runTiming: { ...timing! } };
      changed = true;
    }
    if (event.type === "agent_start" && !child && !record.summary.startedAt && record.summary.status === "running") {
      record.summary = { ...record.summary, startedAt: new Date(envelope.ts).toISOString() };
      changed = true;
    }
    if (event.type === "tool_start" && !child) {
      if (record.summary.status === "running") record.finalCandidate = undefined;
      if (["Task", "TaskResume"].includes(event.toolName) && !record.delegated) {
        record.delegated = true;
        changed = true;
      }
    }
    if (event.type === "usage") {
      const usage = event.usage;
      if (usage.operationId) {
        record.operations.set(usage.operationId, usage);
        const childKey = mcpChildKey(envelope.parentToolCallId, usage.providerId);
        if (childKey) record.children.set(childKey, usage);
        changed = true;
      } else if (usage.operations?.length) {
        for (const op of usage.operations) record.operations.set(op.operationId, op);
        changed = true;
      }
    }
    if (event.type === "turn_end" && !child && event.subagentUsage) {
      record.childReceipts.set(envelope.ts, event.subagentUsage);
      changed = true;
    }
    if (event.type === "message_end" && message?.role === "tool" && message.toolName === "Task") {
      const result = message.toolResult;
      const details = result && typeof result === "object" && "details" in result ? result.details : undefined;
      if (details && typeof details === "object" && "completedAt" in details && "modelId" in details && typeof details.modelId === "string") {
        const key = mcpChildKey(message.toolCallId, details.modelId);
        if (key && !record.children.has(key)) {
          record.children.set(key, undefined);
          changed = true;
        }
      }
    }
    if (event.type === "message_end" && message?.role === "assistant") {
      const usageMap = child ? record.children : record.main;
      const attributed = message.usage
        ? withUsageIdentity(message.usage, {
          operationId: `message:${envelope.sessionId}:${message.id}`,
          usageOrigin: "legacy",
          providerId: message.providerId,
          modelId: message.responseModelId ?? message.modelId,
        })
        : undefined;
      const key = mcpChildKey(envelope.parentToolCallId ?? message.parentToolCallId, message.providerId) ?? message.id;
      if (attributed || !usageMap.has(key)) usageMap.set(key, attributed);
      if (!child && record.summary.status === "running") {
        record.finalCandidate = message.status === "complete" && !message.error && message.content.trim()
          ? message : undefined;
      }
      changed = true;
    }
    if (changed) record.summary = { ...record.summary, revision: (record.summary.revision ?? 0) + 1 };
    if (message && messageEvent) {
      const isRoot = !child && message.role === "user" && !message.steering
        && (!record.root || record.root.role !== "user" || record.root.id === message.id);
      messageEvent.message = { ...message, taskId: turnId, task: this.snapshot(record) };
      if (isRoot) {
        const first = !record.root || record.root.role !== "user";
        record.root = messageEvent.message;
        // 初始 user 由 IPC 写入；这里只补摘要，原事件本身已会转发。
        if (first) void this.publish(record, false).catch(() => undefined);
      } else if ((!record.root && !child && message.role === "assistant" && event.type === "message_end")
          || record.root?.id === message.id) {
        // 计划执行等无新 user 行的入口，使用已有完整消息保存摘要。
        record.root = messageEvent.message;
      }
      if (event.type === "message_end" && event.precedingAssistant) {
        event.precedingAssistant = { ...event.precedingAssistant, taskId: turnId };
      }
    }
    if (changed && (record.summary.status !== "running" || event.type === "agent_start" || timingChanged)) {
      void this.publish(record).catch(() => undefined);
    }
  }

  /** 在 finishTurn 的所有权冻结阶段确定终态，迟到事件只能补充用量。 */
  finish(sessionId: string, turnId: string, status: TaskStatus): Promise<void> {
    const record = this.records.get(this.key(sessionId, turnId));
    if (!record) return Promise.resolve();
    if (record.summary.status !== "running") return this.dirty.has(record) ? this.publish(record) : Promise.resolve();
    const endedAt = record.summary.runTiming?.endedAt ?? Date.now();
    record.summary = {
      ...record.summary, status, endedAt: new Date(endedAt).toISOString(),
      runTiming: record.summary.runTiming ? { ...record.summary.runTiming, endedAt } : undefined,
      revision: (record.summary.revision ?? 0) + 1,
      finalMessageId: status === "completed" ? record.finalCandidate?.id : undefined,
    };
    const published = this.publish(record);
    record.finalCandidate = undefined;
    return published;
  }

  usage(sessionId: string, turnId: string): MessageUsage | undefined {
    const record = this.records.get(this.key(sessionId, turnId));
    if (!record) return undefined;
    this.snapshot(record);
    return record.fullUsage;
  }
}
