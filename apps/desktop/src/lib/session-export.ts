import {
  withoutReasoningReplayPlaceholder,
  type ContextCompactionMark, type MessageAttachment, type MessageUsage, type SessionSummary, type SessionTodo, type UiMessage,
} from "@pi-desktop/shared";
import type { ExportFormat, SessionExportHistory } from "../../shared/session-export";
import { delegateAgentName, delegateModelId, delegateThinkingLevel, generatedImageResults } from "../features/chat/transcript/model";
import {
  assistantTurnTools, buildTranscriptEntries,
  isCompletedSubagentReceipt, type AssistantTurnEntry,
} from "./assistant-turns";
import { requestTextWithoutAnnotations, stripAnnotationMarkerTokens } from "./response-annotations";
import { summarizeSessionUsage } from "./session-timing";
import { mergePendingSessionMessages } from "./session-transcript";
import { delegationIdForMessage } from "./subagent-panel";
import { collectDelegationResults, isDelegationActivityItem } from "./subagent-topology";
import { getRequestSummary } from "./transcript-summary";
import { api } from "./api";

function usageFields(usage?: MessageUsage) {
  if (!usage) return;
  const { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } = usage;
  return { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens };
}

function turnSummary(turn: AssistantTurnEntry) {
  const summary = getRequestSummary(turn);
  const segments = [...new Set([...(turn.earlierSegments ?? []), turn])];
  const tools = segments.flatMap(assistantTurnTools).filter(m => !isCompletedSubagentReceipt(m));
  const usage = summary.usage ?? summarizeSessionUsage(segments.flatMap(s => s.sourceMessages ?? []));
  const models = summary.usageByModel?.map(({ modelId, thinkingLevels }) => ({ modelId, thinkingLevels }));
  return {
    status: turn.task?.status, durationMs: summary.responseDurationMs,
    usage: usageFields(usage), usageIncomplete: summary.incomplete ?? turn.task?.usageIncomplete, models,
    tools: tools.map(({ toolName, toolStatus, toolDurationMs }) => ({ name: toolName, status: toolStatus, durationMs: toolDurationMs })),
  };
}

type ExportMessage = {
  id: string;
  turnId?: string;
  createdAt?: string;
  role: "user" | "assistant" | "agent" | "compaction" | "summary";
  content: string;
  status?: string;
  modelId?: string;
  thinkingLevel?: string;
  agentName?: string;
  generation?: number;
  turn?: ReturnType<typeof turnSummary>;
  attachments?: { name: string; kind: string; mimeType?: string; size?: number; transcript?: string }[];
};

// 只从可见消息投影导出字段，不直接序列化宿主消息、回放数据、工具参数或结果。
export function conversationSnapshot(
  id: string, title: string, history: SessionExportHistory, todos: SessionTodo[],
  imageSources?: Map<string, MessageAttachment[]>,
) {
  const rows = mergePendingSessionMessages(history.messages, history.pending, false);
  const { entries } = buildTranscriptEntries(rows, history.compactions);
  const activities = entries.flatMap(entry => entry.kind === "assistant-turn"
    ? entry.parts.flatMap(part => part.kind === "activity" ? part.items : []) : []);
  const results = collectDelegationResults(activities);
  const reported = new Set<string>();
  const messages: ExportMessage[] = [];
  const addMark = (mark: ContextCompactionMark) => messages.push({
    id: mark.id, role: "compaction", content: "", createdAt: mark.createdAt, generation: mark.generation,
    modelId: mark.summaryModelId, thinkingLevel: mark.summaryThinkingLevel,
  });
  const addMessage = (m: UiMessage) => {
    if (m.role !== "user" && m.role !== "assistant") return;
    let content = m.role === "user" ? m.command || requestTextWithoutAnnotations(m.content)
      : stripAnnotationMarkerTokens(withoutReasoningReplayPlaceholder(m.content), "[$1]");
    if (!content.trim() && m.error) content = m.error.message || m.error.code;
    if (m.attachments?.some(file => file.kind === "image")) imageSources?.set(m.id, m.attachments);
    const attachments = m.attachments?.map(({ name, kind, mimeType, size, voiceTranscript, ref, inlinePath }) => {
      const file = name.split(/[\\/]/).pop() || kind;
      if (inlinePath) content = content.replaceAll(inlinePath, () => `@${file}`);
      if (ref && /^(?:\/|[a-z]:[\\/]|\\\\)/i.test(ref)) content = content.replaceAll(ref, () => file);
      return { name: file, kind, mimeType, size, transcript: voiceTranscript?.text };
    });
    if (!content.trim() && !attachments?.length && !m.error && m.role === "assistant") return;
    const row: ExportMessage = {
      id: m.id, turnId: m.turnId, role: m.role, content, createdAt: m.createdAt, status: m.status,
      modelId: m.responseModelId ?? m.modelId ?? m.usage?.modelId, thinkingLevel: m.usage?.thinkingLevel, attachments,
    };
    messages.push(row);
    return row;
  };
  for (const entry of entries) {
    if (entry.kind === "message") { addMessage(entry.message); continue; }
    if (entry.kind === "compaction") { addMark(entry.mark); continue; }
    let lastReply: ExportMessage | undefined;
    for (const part of entry.parts) {
      if (part.kind === "compaction") addMark(part.mark);
      if (part.kind === "message") {
        const row = addMessage(part.message);
        if (row?.role === "assistant") lastReply = row;
      }
      if (part.kind !== "activity") continue;
      for (const item of part.items) {
        if (item.kind === "tool" && item.message.toolName === "GenerateImages") {
          const { id, turnId, createdAt } = item.message;
          const attachments = generatedImageResults(item.message).images.map(({ path, mimeType }) => ({
            kind: "image" as const, ref: path, name: path, mimeType,
          }));
          if (attachments.length) lastReply = addMessage({ id, turnId, createdAt, role: "assistant", content: "", attachments });
        }
        if (!isDelegationActivityItem(item)) continue;
        const m = item.message;
        const key = delegationIdForMessage(m);
        const result = results.get(key);
        if (!result?.report || (result.reportKind && result.reportKind !== "final") || reported.has(key)) continue;
        reported.add(key);
        messages.push({
          id: m.id, turnId: m.turnId, role: "agent", content: result.report,
          agentName: delegateAgentName(m, item.delegate), modelId: delegateModelId(m) || undefined,
          thinkingLevel: delegateThinkingLevel(m),
        });
      }
    }
    if (entry.continues) continue;
    const turn = turnSummary(entry);
    if (lastReply) lastReply.turn = turn;
    else if (turn.usage || turn.tools.length || turn.status) {
      messages.push({ id: entry.id, role: "summary", content: "", turn });
    }
  }
  return {
    version: 1, sessionId: id, title, exportedAt: new Date().toISOString(),
    turns: messages.filter(m => m.turn).length, usage: usageFields(summarizeSessionUsage(rows)),
    messages, todos: todos.map(({ content, status, priority }) => ({ content, status, priority })),
  };
}

type Snapshot = ReturnType<typeof conversationSnapshot>;
export type ExportDocument = {
  title: string;
  meta: string;
  sections: {
    kind: ExportMessage["role"]; heading: string; body: string; meta?: string;
    attachments?: { label: string; image?: string }[];
  }[];
};

function describeModel(id?: string, levels?: string[]) {
  return [id, ...new Set(levels?.filter(level => level !== "omit"))].filter(Boolean).join(" ");
}

export function exportDocument(snapshot: Snapshot, zh: boolean): ExportDocument {
  const date = new Intl.DateTimeFormat(zh ? "zh-CN" : "en-GB", { dateStyle: "medium", timeStyle: "medium" });
  const tokens = (n: number) => `${n.toLocaleString("en-US")} tokens`;
  const titles = zh ? { user: "用户", assistant: "助手", agent: "子代理", compaction: "上下文已压缩", summary: "本轮统计" }
    : { user: "User", assistant: "Assistant", agent: "Subagent", compaction: "Context compacted", summary: "Turn summary" };
  const meta = [
    `${zh ? "导出于" : "Exported"} ${date.format(new Date(snapshot.exportedAt))}`,
    zh ? `${snapshot.turns} 轮` : `${snapshot.turns} turns`,
    snapshot.usage && tokens(snapshot.usage.totalTokens),
  ].filter(Boolean).join(" · ");
  const sections: ExportDocument["sections"] = snapshot.messages.map(m => {
    const { turn } = m;
    const data: string[] = [];
    if (m.createdAt && Number.isFinite(Date.parse(m.createdAt))) data.push(date.format(new Date(m.createdAt)));
    const model = describeModel(m.modelId, m.thinkingLevel ? [m.thinkingLevel] : []);
    if (model) data.push(model);
    if (m.status && m.status !== "complete") data.push(m.status);
    if (turn) {
      const models = turn.models?.map(model => describeModel(model.modelId, model.thinkingLevels)).filter(Boolean);
      if (models?.length && models.join(", ") !== model) data.push(`${zh ? "本轮" : "Turn"}: ${models.join(", ")}`);
      if (turn.usage) data.push(`${turn.usageIncomplete ? "≥ " : ""}${tokens(turn.usage.totalTokens)}`);
      if (turn.durationMs != null) data.push(`${(turn.durationMs / 1000).toFixed(1)} s`);
      if (turn.tools.length) {
        const errors = turn.tools.filter(t => t.status === "error" || t.status === "denied").length;
        data.push(zh ? `工具 ${turn.tools.length} 次${errors ? `，异常 ${errors} 次` : ""}`
          : `${turn.tools.length} tool calls${errors ? `, ${errors} failed` : ""}`);
      }
    }
    return {
      kind: m.role, heading: [titles[m.role], m.agentName, m.generation && `#${m.generation}`].filter(Boolean).join(" · "),
      body: m.content, meta: data.join(" · "),
      attachments: m.attachments?.map(file => ({
        label: [file.name, file.mimeType, file.size != null && `${file.size.toLocaleString("en-US")} B`, file.transcript].filter(Boolean).join(" · "),
      })),
    };
  });
  if (snapshot.todos.length) {
    const states = zh ? { pending: "待办", in_progress: "进行中", completed: "已完成", cancelled: "已取消" }
      : { pending: "Pending", in_progress: "In progress", completed: "Done", cancelled: "Cancelled" };
    sections.push({ kind: "summary", heading: zh ? "任务清单" : "Tasks",
      body: snapshot.todos.map(t => `- [${states[t.status]}] ${t.content}`).join("\n") });
  }
  return { title: snapshot.title, meta, sections };
}

export function exportMarkdown(doc: ExportDocument) {
  const text = (value: string) => value.replace(/\s+/g, " ").replace(/[\\`*_<>\[\]]/g, "\\$&");
  const parts = [`# ${text(doc.title)}`, `> ${text(doc.meta)}`];
  for (const section of doc.sections) {
    parts.push("---", `## ${text(section.heading)}`);
    if (section.meta) parts.push(`> ${text(section.meta)}`);
    if (section.body) parts.push(section.body);
    for (const file of section.attachments ?? []) parts.push(`- ${text(file.label)}`);
  }
  return parts.join("\n\n") + "\n";
}

async function readHistory(session: SessionSummary, zh: boolean): Promise<SessionExportHistory> {
  if (session.source !== "pi-native") {
    try {
      return await api.readSessionExport(session.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (!reason.includes("transcript changed during history paging") &&
          !reason.includes("Invalid or changed transcript window while restoring session history")) throw error;
      throw new Error(zh
        ? "读取时对话内容发生了变化，请重新导出。如果任务仍在运行，请等本轮结束后再试。"
        : "The conversation changed while it was being read. Try exporting again, or wait for the current turn to finish.",
        { cause: error });
    }
  }
  // 原生 Pi 每次读取最多 500 条，按物理位置向前翻页，不能只导出最后一屏。
  const pages: UiMessage[][] = [];
  let before: number | undefined;
  let revision: string | undefined;
  for (;;) {
    const { session: page } = await api.getSession(session.id, { messageBefore: before, messageLimit: 500 });
    if (!page || page.messageStart == null || (revision && revision !== page.updatedAt) ||
        (before != null && (page.messageStart >= before || page.messageStart + page.messages.length !== before))) {
      throw new Error(zh ? "原生对话已变化或读取不完整，请重新导出" : "Native conversation changed or is incomplete. Try again.");
    }
    pages.push(page.messages);
    if (!page.hasMoreBefore) break;
    revision = page.updatedAt;
    before = page.messageStart;
  }
  return { messages: pages.reverse().flat(), pending: [], compactions: [] };
}

async function exportPdf(doc: ExportDocument, snapshot: Snapshot, files: Map<string, MessageAttachment[]>, zh: boolean) {
  const [{ renderSessionPdfBody }, { default: logo }] = await Promise.all([
    import("./session-export-pdf"), import("../assets/brand/logo-light.png?inline"),
  ]);
  for (const [i, m] of snapshot.messages.entries()) {
    const labels = doc.sections[i].attachments;
    if (!labels) continue;
    for (const [j, file] of (files.get(m.id) ?? []).entries()) {
      if (file.kind !== "image" || !labels[j]) continue;
      try {
        const result = await api.fsReadImageDataUrl(file.ref, file.mimeType, snapshot.sessionId);
        if (result.kind === "image" && result.dataUrl) labels[j].image = result.dataUrl;
      } catch {
        // 历史附件可能已移走；保留文件名和大小，不让单张缺图中断整份文档。
      }
    }
  }
  return renderSessionPdfBody(doc, logo, zh);
}

export async function exportSession(session: SessionSummary, title: string, format: ExportFormat, zh: boolean) {
  const [history, tasks] = await Promise.all([
    readHistory(session, zh), session.source === "pi-native" ? undefined : api.getTodos(session.id),
  ]);
  // 图片来源仅用于 PDF 取图，绝对路径不进入可序列化的快照。
  const files = new Map<string, MessageAttachment[]>();
  const snapshot = conversationSnapshot(session.id, title, history, tasks?.todos ?? [], files);
  if (format === "json") return api.saveSessionExport({ title, format, content: JSON.stringify(snapshot, null, 2) });
  const doc = exportDocument(snapshot, zh);
  const content = format === "md" ? exportMarkdown(doc) : await exportPdf(doc, snapshot, files, zh);
  return api.saveSessionExport({ title, format, content });
}
