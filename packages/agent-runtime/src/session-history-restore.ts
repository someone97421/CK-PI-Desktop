import { ErrorCodes, type ContextCompactionRecord, type UiMessage } from "@pi-desktop/shared";
import { hydrateAttachmentHistory, type AttachmentHistoryContext } from "./attachment-history.js";
import { mediaStore } from "./media-store.js";

type RestoreOptions = {
  attachmentContext: AttachmentHistoryContext;
  currentPrompt?: string;
  userMessageId?: string;
  hostStartedTurn?: boolean;
};
type HistoryHost = { call<T>(method: string, params: Record<string, unknown>): Promise<T> };
type Cursor = { position: number; generation: string };
type ContextPage = {
  messages: UiMessage[];
  compaction?: ContextCompactionRecord | null;
  nextCursor?: Cursor | null;
  excludedCheckpointAnchor?: number | null;
  readBytes: number;
};

/** Restore the active checkpoint and all context pages in chronological order. */
export async function restoreSessionHistory(host: HistoryHost, sessionId: string, options: RestoreOptions): Promise<{
  history: UiMessage[];
  compaction?: ContextCompactionRecord;
  checkpointAnchorIndex?: number;
}> {
  const { messages, compaction, anchorIndex: anchor } = await readContextMessages(host, sessionId,
    options.currentPrompt !== undefined ? options.userMessageId : undefined);
  let anchorIndex = anchor;
  const history = await hydrateAttachmentHistory(messages, options.attachmentContext);
  if (options.currentPrompt !== undefined && !options.userMessageId && !options.hostStartedTurn) {
    const last = history.at(-1);
    if (last?.role === "user" && last.content === options.currentPrompt) {
      if (last.id === compaction?.throughMessageId) anchorIndex = history.length - 1;
      history.pop();
    }
  }
  return {
    history,
    ...(compaction ? { compaction } : {}),
    ...(anchorIndex !== undefined ? { checkpointAnchorIndex: anchorIndex } : {}),
  };
}

/** 仅取对话正文时不加载历史附件，也不重放工具媒体。 */
export async function readContextMessages(host: HistoryHost, sessionId: string, excludedPromptId?: string,
  audio?: { turns: number; signal: AbortSignal }) {
  const excludeMessageIds = excludedPromptId ? [excludedPromptId] : [];
  const messages: UiMessage[] = [];
  let compaction: ContextCompactionRecord | undefined;
  let anchorIndex: number | undefined;
  let cursor: Cursor | undefined;
  let messageLimit = 32;
  do {
    audio?.signal.throwIfAborted();
    let page: ContextPage | null | undefined;
    try {
      const detail = await host.call<{ session?: ContextPage | null }>("session.restoreContext", {
        id: sessionId, excludeMessageIds, messageLimit, ...(cursor ? { cursor } : {}),
      });
      page = detail.session;
    } catch (error) {
      const failure = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
      if ((failure?.data?.errorCode ?? failure?.errorCode) !== ErrorCodes.LIMIT_EXCEEDED || messageLimit === 1) throw error;
      messageLimit = Math.floor(messageLimit / 2);
      continue;
    }
    if (!page) throw Object.assign(new Error("session not found while restoring history"), { errorCode: "SESSION_NOT_FOUND" });
    const next = page.nextCursor;
    if (!Array.isArray(page.messages) || !Number.isSafeInteger(page.readBytes) || page.readBytes < 0 ||
      (next != null && (!Number.isSafeInteger(next.position) || next.position <= (cursor?.position ?? 0) ||
        typeof next.generation !== "string" || !next.generation || (cursor && cursor.generation !== next.generation)))) {
      throw Object.assign(new Error("Invalid model context restore response"), { errorCode: ErrorCodes.INTERNAL });
    }
    if (!cursor && page.compaction) compaction = page.compaction;
    const anchor = page.excludedCheckpointAnchor;
    const throughId = compaction?.throughMessageId;
    if (anchor != null && (!Number.isSafeInteger(anchor) || anchor < 0 || anchor > page.messages.length ||
      anchorIndex !== undefined || !throughId || !excludeMessageIds.includes(throughId))) {
      throw Object.assign(new Error("Invalid excluded checkpoint anchor"), { errorCode: ErrorCodes.INTERNAL });
    }
    for (let index = 0; index <= page.messages.length; index++) {
      if (index === anchor) anchorIndex = messages.length;
      const message = page.messages[index];
      if (!message) continue;
      if (message.id === excludedPromptId) {
        if (anchor == null && message.id === throughId) anchorIndex = messages.length;
      } else {
        if (!audio) {
          messages.push(await mediaStore.externalize(message).catch(() => message));
        } else if ((message.role === "user" || message.role === "assistant") && !message.parentToolCallId && !message.nestedParentToolCallId) {
          messages.push({ ...message, thinking: undefined, toolResult: undefined,
            attachments: message.attachments?.map(({ kind, name, ref, inlinePath, audioUnderstanding, videoUnderstanding }) =>
              ({ kind, name, ref, inlinePath, audioUnderstanding, videoUnderstanding })) });
        }
      }
    }
    if (audio) {
      let remaining = audio.turns;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === "user" && !messages[i].sessionMessage && --remaining === 0) {
          messages.splice(0, i);
          break;
        }
      }
    }
    if (!next) break;
    cursor = next;
  } while (true);
  return { messages, compaction, anchorIndex };
}

/** Load only persisted Task receipts for fork snapshot recovery. */
export async function readSessionSubagentResults(host: HistoryHost, id: string): Promise<UiMessage[]> {
  const history: UiMessage[] = [];
  let after = -1;
  let messageLimit = 32;
  for (;;) {
    let page: { messages: UiMessage[]; next: number | null };
    try {
      page = await host.call("session.subagentResultsPage", { id, after, messageLimit });
    } catch (error) {
      const failure = error as { errorCode?: unknown; data?: { errorCode?: unknown } } | null;
      if ((failure?.data?.errorCode ?? failure?.errorCode) !== ErrorCodes.LIMIT_EXCEEDED || messageLimit === 1) throw error;
      messageLimit = Math.floor(messageLimit / 2);
      continue;
    }
    history.push(...page.messages);
    if (page.next === null) return history;
    if (!Number.isSafeInteger(page.next) || page.next <= after) {
      throw Object.assign(new Error("Invalid subagent result cursor"), { errorCode: ErrorCodes.INTERNAL });
    }
    after = page.next;
  }
}
