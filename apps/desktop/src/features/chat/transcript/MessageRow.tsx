import { EMPTY_ASSISTANT_CITATIONS } from "../../../lib/assistant-citations";
import {
  memo,
  useContext,
  useMemo,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import {
  browserReferenceLabel,
  browserReferenceSpans,
  splitComposerDirectoryPrompt,
  splitInlineContent,
  type BrowserReference,
  type UiMessage,
} from "@pi-desktop/shared";
import { pluginReferenceSpans, type PluginReference } from "@pi-desktop/plugin-sdk";
import { pluginWorkPanelTab } from "../../../lib/work-panel-tabs";
import { MessageReferenceEdit } from "./MessageReferenceEdit";
import { DirectoryReferenceCard } from "../DirectoryReferenceCard";
import { useOpenChatFileRef } from "../../../hooks/use-preview-target";
import { sessionWorkspacePath } from "../../../lib/session-workspace";
import { sessionAllows } from "../../../lib/remote-session-safety";
import { useHasMessageEntries, useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { cachedSkillTitle } from "../../../lib/composer-command-source";
import { useAppStore } from "../../../stores/app-store";
import { useExpertsStore } from "../../experts/experts-store";
import { Markdown } from "../../../components/Markdown";
import {
  IconBookOpen,
  IconBot,
  IconPlug,
  IconChevronLeft,
  IconChevronRight,
  IconCode,
  IconGlobe,
  IconPencil,
  IconTextSelect,
  IconTrash,
} from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import { TranscriptReadOnlyContext, useActiveSessionTitle } from "./context";
import { selectionMarkdownWithinRow } from "../../../lib/selection-quote";
import { requestTextWithoutAnnotations } from "../../../lib/response-annotations";
import { IconQuote, IconChat } from "../../../components/icons";
import { userMessageMenuItems } from "./menu-items";
import { ActionSlotSide } from "./ActionBarSlots";
import { slotMessage } from "../../../plugins/renderer-slots/slot-message";
import { SessionMessageOrigin } from "./SessionMessageOrigin";
import {
  CopyButton,
  FileRefChip,
  LinkifiedText,
  MessageAttachmentImage,
  SessionLinkChip,
  MessageTimestamp,
} from "./shared";
import {
  useChatTextActions,
  useTranscriptMenu,
} from "./TranscriptMenu";
import { getExtraMessageAttachments } from "./extra-attachments";
import { directionAttr } from "../../../lib/text-direction";
import { CollapsibleUserText } from "./CollapsibleUserText";
import { splitChatText } from "../../../lib/chat-links";
import { browserReferenceTooltip } from "../composer/browser-references";
import { TranscriptImageGallery } from "./transcript-image-gallery";

const USER_PREVIEW_LIMIT = 1024;

type MessageReference = { kind: "browser"; reference: BrowserReference } | { kind: "plugin"; reference: PluginReference };
type MessageReferenceSpan = MessageReference & { start: number; end: number };
type MentionSpan = { start: number; end: number; kind: "mention"; agent: boolean; title: string };

function messageReferenceSpans(text: string): MessageReferenceSpan[] {
  const spans: MessageReferenceSpan[] = [
    ...browserReferenceSpans(text).map((span) => ({ ...span, kind: "browser" as const })),
    ...pluginReferenceSpans(text).map((span) => ({ ...span, kind: "plugin" as const })),
  ];
  let cursor = 0;
  return spans.sort((a, b) => a.start - b.start).filter((span) => {
    if (span.start < cursor) return false;
    cursor = span.end;
    return true;
  });
}

function invocationSpans(message: UiMessage, references: MessageReferenceSpan[]): (MessageReferenceSpan | MentionSpan)[] {
  const command = message.command ?? "";
  const mentions: MentionSpan[] = [
    ...(message.skillMentions ?? []).map(({ start, end, id }) => ({ start, end, kind: "mention" as const, agent: false, title: id })),
    ...(message.agentMentions ?? []).map(({ start, end, name }) => ({ start, end, kind: "mention" as const, agent: true, title: name })),
  ].filter((mention) => !references.some(({ start, end }) => mention.start < end && mention.end > start));
  let cursor = 0;
  for (const mention of mentions.sort((a, b) => a.start - b.start)) {
    if (
      !Number.isInteger(mention.start) ||
      !Number.isInteger(mention.end) ||
      mention.start < cursor ||
      mention.end > command.length ||
      !command.slice(mention.start, mention.end).startsWith(mention.agent ? "@" : "/")
    ) return references;
    cursor = mention.end;
  }
  return [...mentions, ...references].sort((a, b) => a.start - b.start);
}

function BrowserHistoryChip({ reference, ...position }: {
  reference: BrowserReference;
  "data-source-start"?: number;
  "data-source-end"?: number;
}) {
  const Icon = { page: IconGlobe, selection: IconTextSelect, element: IconCode }[reference.kind];
  return (
    <span className="composer-chip" data-kind="plugin" data-plugin-mark="mark" data-browser-reference={reference.kind}
      title={browserReferenceTooltip(reference)} {...position}>
      <span className="composer-chip-icon" aria-hidden><Icon size={13} /></span>
      <span className="composer-chip-name" dir="auto">{browserReferenceLabel(reference)}</span>
    </span>
  );
}

function HistoryReferenceChip({ part, sessionId, ...position }: {
  part: MessageReference;
  sessionId: string;
  "data-source-start"?: number;
  "data-source-end"?: number;
}) {
  if (part.kind === "browser") return <BrowserHistoryChip reference={part.reference} {...position} />;
  return <PluginHistoryChip reference={part.reference} sessionId={sessionId} {...position} />;
}

function PluginHistoryChip({ reference, sessionId, ...position }: {
  reference: PluginReference;
  sessionId: string;
  "data-source-start"?: number;
  "data-source-end"?: number;
}) {
  const viewId = useAppStore((state) => {
    if (document.documentElement.dataset.webRemote === "true" || state.activeSessionId !== sessionId ||
      state.sessions.find((session) => session.id === sessionId)?.source === "remote") return undefined;
    const views = state.pluginViews.filter((view) => view.pluginId === reference.pluginId && view.placement !== "sidebar");
    return reference.viewId ? views.find((view) => view.viewId === reference.viewId)?.viewId
      : views.length === 1 ? views[0].viewId : undefined;
  });
  const attributes = { className: "composer-chip", "data-kind": "plugin", "data-plugin-mark": "mark", title: reference.description || reference.label, ...position };
  const name = <>
    <span className="composer-chip-icon" aria-hidden><IconPlug size={13} /></span>
    <span className="composer-chip-name" dir="auto">{reference.label}</span>
  </>;
  if (!viewId) return <span {...attributes}>{name}</span>;
  return <button type="button" {...attributes} onClick={() => {
    const state = useAppStore.getState();
    if (state.activeSessionId !== sessionId || state.selectingSessionId) return;
    state.openWorkPanelTabForSession(sessionId, { ...pluginWorkPanelTab(reference.pluginId, viewId), location: reference.location });
  }}>{name}</button>;
}

export const MessageRow = memo(function MessageRow({
  message,
  isRunning,
  readingAnchor = false,
}: {
  message: UiMessage;
  isRunning: boolean;
  /** Top-level transcript rows anchor the reading position. */
  readingAnchor?: boolean;
}) {
  const { t } = useTranslation();
  const openTranscriptMenu = useTranscriptMenu();
  const { copyText, selectText } = useChatTextActions();
  const prepareUserMessageEdit = useAppStore((s) => s.prepareUserMessageEdit);
  const editUserMessage = useAppStore((s) => s.editUserMessage);
  const deleteMessage = useAppStore((s) => s.deleteMessage);
  const paneSessionId = useSlotSessionId();
  const activateMessageRevision = useAppStore((s) => s.activateMessageRevision);
  const unavailable = useExpertsStore((state) => state.resolutions[paneSessionId]?.status === "unavailable");
  const session = useAppStore((s) => s.sessions.find((item) => item.id === paneSessionId));
  const canEditMessages = sessionAllows(session ?? (paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined), "canEditMessages");
  const isUser = message.role === "user";
  const isSessionMessage = Boolean(message.sessionMessage);
  const editableUserMessage = isUser && !isSessionMessage && canEditMessages;
  const localToolsAllowed = sessionAllows(session ?? (paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined), "canUseLocalTools");
  const workspaceRoot = useAppStore((s) => localToolsAllowed ? sessionWorkspacePath(session, s.workspace?.path) ?? undefined : undefined);
  const openFileRef = useOpenChatFileRef();
  // userAction belongs to user cards; other rows keep a plugin-free bar.
  const hasUserActions = useHasMessageEntries("userAction");
  const slotUser = isUser && hasUserActions ? slotMessage("user", message) : undefined;
  // Slash prompts are stored expanded; editing works on the typed form so the
  // resent turn re-expands the template (D123).
  const editSeed = (editableUserMessage && message.command) || requestTextWithoutAnnotations(message.content || "");
  const [editing, setEditing] = useState(false);
  const [referenceEditSeed, setReferenceEditSeed] = useState<string | null>(null);
  const [loadingEdit, setLoadingEdit] = useState(false);
  const editRequest = useRef<AbortController | null>(null);
  useEffect(() => () => editRequest.current?.abort(), []);
  const [editValue, setEditValue] = useState(editSeed);
  const [retryingEdit, setRetryingEdit] = useState(false);
  const copyLabel = t("chat.copy");
  const editLabel = t("chat.editMessage");
  const deleteLabel = t("chat.deleteMessage");
  const quoteLabel = t("chat.quote");
  const sideChatLabel = t("chat.startSideChat");
  const sessionTitle = useActiveSessionTitle();
  const openSideChat = useAppStore((s) => s.openSideChat);
  const quoteMessageIntoComposer = useAppStore((s) => s.quoteMessageIntoComposer);
  const transcriptReadOnly = useContext(TranscriptReadOnlyContext);
  // Runtime chunks are already progressive. Rendering that source directly
  // avoids a second per-frame state loop while Markdown memoizes stable blocks.
  const displayed = message.content || "";
  const directories = useMemo(
    () => isUser ? splitComposerDirectoryPrompt(displayed) : { text: displayed, paths: [] },
    [isUser, displayed],
  );
  const folderSessionId = sessionAllows(session ?? { id: paneSessionId }, "canUseLocalTools")
    ? paneSessionId : undefined;
  const hasAnswer = Boolean((message.content || "").trim());
  const revisionCount = message.revisionCount ?? 0;
  const activeRevision = message.activeRevision ?? revisionCount;
  const showRevisionPager = editableUserMessage && revisionCount > 1;
  const commandReferences = useMemo(
    () => editableUserMessage && message.command ? messageReferenceSpans(message.command) : [],
    [editableUserMessage, message.command],
  );
  const invocation = editableUserMessage && (message.skillMentions?.length || message.agentMentions?.length || commandReferences.length)
    ? message.command : undefined;
  const visibleUserText = invocation || requestTextWithoutAnnotations(displayed);
  // 展开后的命令可能不再包含原文，不能将命令偏移直接当作正文偏移。
  const userSourceOffset = invocation ? displayed.lastIndexOf(invocation) : displayed.length - visibleUserText.length;
  const { parts: userContentParts, paragraphText } = useMemo(() => {
    const references = invocation ? invocationSpans(message, commandReferences) : isUser ? messageReferenceSpans(visibleUserText) : [];
    let paragraphText = visibleUserText;
    if (references.length) {
      // 等长遮罩保留正文偏移，同时避免把引用里的换行或路径当作段落或附件。
      let cursor = 0;
      const chunks = references.map(({ start, end }) => {
        const chunk = visibleUserText.slice(cursor, start) + "\uFFFC".repeat(end - start);
        cursor = end;
        return chunk;
      });
      paragraphText = chunks.join("") + visibleUserText.slice(cursor);
    }
    const { parts } = splitInlineContent(paragraphText, message.attachments ?? []);
    if (!references.length) return { parts, paragraphText };
    const displayParts: (typeof parts[number] | MessageReferenceSpan | MentionSpan)[] = [];
    let referenceIndex = 0;
    for (const part of parts) {
      if (part.kind !== "text") {
        displayParts.push(part);
        continue;
      }
      let start = part.start;
      for (; referenceIndex < references.length && references[referenceIndex].end <= part.end; referenceIndex++) {
        const reference = references[referenceIndex];
        if (start < reference.start) {
          displayParts.push({ kind: "text", start, end: reference.start, text: visibleUserText.slice(start, reference.start) });
        }
        displayParts.push(reference);
        start = reference.end;
      }
      if (start < part.end) displayParts.push({ ...part, start, text: visibleUserText.slice(start, part.end) });
    }
    return { parts: displayParts, paragraphText };
  }, [isUser, message, visibleUserText, invocation, commandReferences]);
  const extraAttachments = useMemo(() => {
    return getExtraMessageAttachments(
      editableUserMessage && message.command && !invocation ? "" : paragraphText,
      message.attachments,
      workspaceRoot,
    ).filter((attachment) => !userContentParts.some(
      (part) => part.kind === "attachment" && part.attachment === attachment,
    ));
  }, [message.attachments, message.command, editableUserMessage, invocation, paragraphText, workspaceRoot, userContentParts]);
  const userTextDirection = directionAttr(editableUserMessage && message.command ? message.command : paragraphText);
  const renderVoiceTranscript = (ref: string, text: string) => (
    <CollapsibleUserText messageId={message.id} voice={{ ref, text }} />
  );
  const renderContentPart = (
    part: (typeof userContentParts)[number],
    index: number,
    keyPrefix: string,
  ) => {
    const position = userSourceOffset < 0 ? {} : {
      "data-source-start": userSourceOffset + part.start,
      "data-source-end": userSourceOffset + part.end,
    };
    if (part.kind === "browser" || part.kind === "plugin") {
      return <HistoryReferenceChip key={`${keyPrefix}-${index}`} part={part} sessionId={paneSessionId} {...position} />;
    }
    if (part.kind === "mention") {
      const { agent, title } = part;
      return (
        <span key={`${keyPrefix}-${index}`} className="composer-chip" data-kind={agent ? "agent" : "skill"}
          title={agent ? `@${title}` : title} {...position}>
          <span className="composer-chip-icon" aria-hidden>
            {agent ? <IconBot size={13} /> : <IconBookOpen size={13} />}
          </span>
          <span className="composer-chip-name">{agent ? title : cachedSkillTitle(workspaceRoot ?? "", session?.mode ?? "agent", title, paneSessionId) || title}</span>
        </span>
      );
    }
    if (part.kind === "text") {
      const pieces = [];
      let cursor = 0;
      for (const match of part.text.matchAll(/<dir>[^<>]+<\/dir>/g)) {
        const path = splitComposerDirectoryPrompt(match[0]).paths[0];
        if (!path) continue;
        const start = match.index;
        if (start > cursor) pieces.push(
          <LinkifiedText key={`text-${cursor}`} text={part.text.slice(cursor, start)}
            renderVoiceTranscript={renderVoiceTranscript}
            attachments={message.attachments} sourceOffset={userSourceOffset < 0 ? undefined : userSourceOffset + part.start + cursor} />,
        );
        pieces.push(<DirectoryReferenceCard key={`directory-${start}`} path={path} sessionId={folderSessionId} />);
        cursor = start + match[0].length;
      }
      if (cursor < part.text.length) pieces.push(
        <LinkifiedText key={`text-${cursor}`} text={part.text.slice(cursor)}
          renderVoiceTranscript={renderVoiceTranscript}
          attachments={message.attachments} sourceOffset={userSourceOffset < 0 ? undefined : userSourceOffset + part.start + cursor} />,
      );
      return <span key={`${keyPrefix}-${index}`}>{pieces}</span>;
    }
    return part.attachment.kind === "image" ? (
      <MessageAttachmentImage
        key={`${keyPrefix}-${index}`}
        attachment={part.attachment}
        onOpenFile={openFileRef}
        inline
        {...position}
      />
    ) : part.attachment.kind === "session" ? (
      <SessionLinkChip
        key={`${keyPrefix}-${index}`}
        sessionId={part.attachment.ref}
        fallbackName={part.attachment.name}
        {...position}
      />
    ) : (
      <FileRefChip
        key={`${keyPrefix}-${index}`}
        attachment={part.attachment}
        renderVoiceTranscript={renderVoiceTranscript}
        line={part.attachment.lineRange?.start}
        name={part.attachment.name}
        path={part.attachment.ref}
        kind={part.attachment.kind}
        mimeType={part.attachment.mimeType}
        audioUnderstanding={part.attachment.audioUnderstanding}
        videoUnderstanding={part.attachment.videoUnderstanding}
        onOpen={openFileRef}
        {...position}
      />
    );
  };
  // An attachment the body does not already name inline continues the body
  // text instead of taking a line of its own above it.
  const attachmentChips = extraAttachments.length ? (
    <span
      className="message-attachments"
      role="list"
      aria-label={t("chat.messageAttachments")}
    >
      {extraAttachments.map((attachment) =>
        attachment.kind === "image" ? (
          <MessageAttachmentImage
            key={`${attachment.ref}:${attachment.name}`}
            attachment={attachment}
            onOpenFile={openFileRef}
          />
        ) : attachment.kind === "session" ? (
          <span key={`${attachment.ref}:${attachment.name}`} role="listitem">
            <SessionLinkChip sessionId={attachment.ref} fallbackName={attachment.name} />
          </span>
        ) : (
          <span key={`${attachment.ref}:${attachment.name}`} role="listitem">
            <FileRefChip
              attachment={attachment}
              renderVoiceTranscript={renderVoiceTranscript}
              line={attachment.lineRange?.start}
              name={attachment.name}
              path={attachment.ref}
              kind={attachment.kind}
              mimeType={attachment.mimeType}
              audioUnderstanding={attachment.audioUnderstanding}
              videoUnderstanding={attachment.videoUnderstanding}
              onOpen={openFileRef}
            />
          </span>
        ),
      )}
    </span>
  ) : null;

  const commandChip = editableUserMessage && message.command && !invocation ? message.command : undefined;
  const displayText = commandChip ?? visibleUserText;
  const previewEnd = /[\uD800-\uDBFF]/.test(displayText.charAt(USER_PREVIEW_LIMIT - 1)) ? USER_PREVIEW_LIMIT - 1 : USER_PREVIEW_LIMIT;
  const renderUserParagraphs = (limit?: number) => {
    const paragraphs: ReactNode[] = [];
    let paragraphStart = 0;
    for (const paragraph of paragraphText.slice(0, limit).match(/[^\n]*(?:\n+|$)/g) ?? []) {
      if (!paragraph) continue;
      const start = paragraphStart;
      const end = start + paragraph.length;
      paragraphStart = end;
      paragraphs.push(
        <span key={start} dir={directionAttr(paragraph)} style={{ display: "block", textAlign: "start" }}>
          {userContentParts.map((part, index) => {
            if (part.end <= start || part.start >= end) return null;
            if (part.kind !== "text") return limit !== undefined && part.end > limit
              ? null : renderContentPart(part, index, `paragraph-${start}`);
            const sliceStart = Math.max(start, part.start);
            const sliceEnd = Math.min(end, part.end);
            if (sliceEnd === limit && sliceEnd < part.end) {
              // 截断的链接不能被重新解析为另一个可点击目标。
              let offset = sliceStart;
              let safeEnd = sliceStart;
              for (const segment of splitChatText(part.text.slice(sliceStart - part.start), workspaceRoot)) {
                offset += segment.text.length;
                if (offset > sliceEnd) break;
                if (segment.kind === "target") safeEnd = offset;
              }
              return <span key={`paragraph-${start}-${index}`}>
                {safeEnd > sliceStart ? renderContentPart({ ...part, start: sliceStart, end: safeEnd,
                  text: visibleUserText.slice(sliceStart, safeEnd) }, index, `paragraph-${start}`) : null}
                <span data-source-start={userSourceOffset < 0 ? undefined : userSourceOffset + safeEnd}
                  data-source-end={userSourceOffset < 0 ? undefined : userSourceOffset + sliceEnd}>{visibleUserText.slice(safeEnd, sliceEnd)}</span>
              </span>;
            }
            return renderContentPart({
              ...part,
              start: sliceStart,
              end: sliceEnd,
              text: part.text.slice(sliceStart - part.start, sliceEnd - part.start),
            }, index, `paragraph-${start}`);
          })}
          {end === visibleUserText.length ? attachmentChips : null}
        </span>,
      );
    }
    return paragraphs.length ? paragraphs : attachmentChips;
  };
  const beginEdit = async () => {
    if (!editableUserMessage || unavailable || isRunning || loadingEdit || transcriptReadOnly) return;
    const request = new AbortController();
    editRequest.current?.abort();
    editRequest.current = request;
    setLoadingEdit(true);
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.activeSessionId !== previous.activeSessionId ||
          state.selectingSessionId !== previous.selectingSessionId) request.abort();
    });
    request.signal.addEventListener("abort", () => {
      unsubscribe();
      if (editRequest.current === request) setLoadingEdit(false);
    }, { once: true });
    try {
      const full = await prepareUserMessageEdit(message.id, request.signal);
      if (!full || request.signal.aborted || editRequest.current !== request) return;
      const seed = full.command || requestTextWithoutAnnotations(full.content || "");
      setReferenceEditSeed(pluginReferenceSpans(seed).length ? seed : null);
      setEditValue(seed);
      setEditing(true);
    } finally {
      unsubscribe();
      if (editRequest.current === request) {
        editRequest.current = null;
        setLoadingEdit(false);
      }
    }
  };
  const cancelEdit = () => {
    setEditValue(editSeed);
    setEditing(false);
  };
  const retryEdit = async () => {
    const next = editValue.trim();
    if (!editableUserMessage || unavailable || retryingEdit || (!next && !message.attachments?.length)) return;
    setRetryingEdit(true);
    const saved = await editUserMessage(message.id, next, message.attachments);
    setRetryingEdit(false);
    if (saved) setEditing(false);
  };
  /*
    The pointer path to the actions the hover row already offers. Only a human
    turn is owned here: an assistant answer belongs to its turn, so this row
    must not answer for one — it would offer Copy without the Regenerate and
    Branch items that live on the turn.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!isUser) return;
    const transcript = event.target instanceof Element
      ? event.target.closest<HTMLElement>(".voice-transcript .message-user-text") : null;
    openTranscriptMenu(event, {
      label: t("chat.messageMenu"),
      items: userMessageMenuItems({
        t,
        text: editing ? editValue : transcript?.textContent ?? requestTextWithoutAnnotations(message.content || ""),
        selectTarget: transcript ?? event.currentTarget.querySelector<HTMLElement>(
          editing ? ".message-edit-input" : ".message-bubble",
        ),
        editable: editableUserMessage && !editing && !loadingEdit && !transcriptReadOnly,
        running: isRunning,
        revision: !editing && showRevisionPager && !transcriptReadOnly
          ? { count: revisionCount, active: activeRevision }
          : null,
        actions: { copyText, selectText },
        onActivateRevision: (index) =>
          void activateMessageRevision(message.id, index),
        onEdit: unavailable ? undefined : () => void beginEdit(),
        onDelete: () => void deleteMessage(message.id),
      }),
    });
  };
  return (
    <div
      className={`message-row ${isSessionMessage ? "session-message" : isUser ? "user" : message.role}`}
      data-minimap-id={message.id}
      data-message-id={message.id}
      data-reading-anchor={readingAnchor ? message.id : undefined}
      data-row-role={isSessionMessage ? undefined : message.role}
      onContextMenu={onContextMenu}
      role={message.role === "system" ? "status" : "article"}
      aria-label={message.role === "system" ? undefined : isSessionMessage ? t("sessionCollaboration.agentMessage") : isUser ? t("chat.userMessage") : t("chat.assistantMessage")}
    >
      <div className="message-col">
        {message.sessionMessage ? <SessionMessageOrigin origin={message.sessionMessage} /> : null}
        {isUser || displayed ? (
          <div className="message-bubble">
            {editing && editableUserMessage ? (
              <form
                className="message-edit"
                aria-busy={retryingEdit || undefined}
                onSubmit={(event) => {
                  event.preventDefault();
                  void retryEdit();
                }}
              >
                {referenceEditSeed !== null ? (
                  <MessageReferenceEdit seed={referenceEditSeed} sessionId={paneSessionId} label={editLabel}
                    removeLabel={(name) => t("chat.removePluginMark", { name })} disabled={retryingEdit} onChange={setEditValue}
                    onCancel={cancelEdit} onSubmit={() => void retryEdit()} />
                ) : <textarea
                  className="message-edit-input selectable"
                  value={editValue}
                  rows={Math.min(12, Math.max(3, editValue.split("\n").length))}
                  aria-label={editLabel}
                  autoFocus
                  spellCheck={false}
                  autoCorrect="off"
                  autoCapitalize="off"
                  disabled={retryingEdit}
                  onChange={(event) => setEditValue(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === "Escape") {
                      cancelEdit();
                    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                      event.preventDefault();
                      void retryEdit();
                    }
                  }}
                />}
                <div className="message-edit-actions">
                  <button
                    type="button"
                    className="icon-btn message-edit-cancel"
                    disabled={retryingEdit}
                    onClick={cancelEdit}
                  >
                    {t("chat.cancelEdit")}
                  </button>
                  <button
                    type="submit"
                    className="send-btn message-edit-submit"
                    disabled={unavailable || retryingEdit || (!editValue.trim() && !message.attachments?.length)}
                  >
                    {retryingEdit ? t("chat.retryingEdit") : t("chat.retryEdit")}
                  </button>
                </div>
              </form>
            ) : isUser ? (
              <TranscriptImageGallery>
                {visibleUserText || message.command ? (
                  <CollapsibleUserText messageId={message.id} dir={userTextDirection}
                    preview={displayText.length > USER_PREVIEW_LIMIT ? <>
                      {commandChip ? <code className="chat-command-chip">{commandChip.slice(0, previewEnd)}</code>
                        : renderUserParagraphs(previewEnd)}
                      {attachmentChips}
                    </> : undefined}>
                    {() => commandChip ? (
                      <>
                        <code
                          className="chat-command-chip"
                          data-source-start={0}
                          data-source-end={message.content.length}
                          title={directories.text}
                        >
                          {message.command}
                        </code>
                        {userContentParts
                          .filter((part) => part.kind === "attachment")
                          .map((part, index) => renderContentPart(part, index, "inline"))}
                        {attachmentChips}
                      </>
                    ) : renderUserParagraphs()}
                  </CollapsibleUserText>
                ) : attachmentChips}
              </TranscriptImageGallery>
            ) : (
              <div className="prose-chat">
                <TranscriptImageGallery>
                  <Markdown source={displayed} assistantCitations={message.role === "assistant"
                    ? message.hostedSearch?.citations ?? EMPTY_ASSISTANT_CITATIONS
                    : undefined} />
                </TranscriptImageGallery>
              </div>
            )}
          </div>
        ) : null}
        {!editing && !transcriptReadOnly && (hasAnswer || showRevisionPager) ? (
          <div className="message-actions">
            <MessageTimestamp createdAt={message.createdAt} />
            {slotUser && <ActionSlotSide slot="userAction" side="left" message={slotUser} hasAttachments={Boolean(message.attachments?.length)} />}
            {showRevisionPager ? (
              <div className="message-revision-pager" role="group" aria-label={t("chat.revisions")}>
                <TooltipButton
                  className="copy-btn icon revision-nav"
                  tooltip={t("chat.revisionPrev")}
                  ariaLabel={t("chat.revisionPrev")}
                  disabled={isRunning || activeRevision <= 1}
                  onClick={() =>
                    void activateMessageRevision(message.id, Math.max(1, activeRevision - 1))
                  }
                >
                  <IconChevronLeft size={13} />
                </TooltipButton>
                <span className="message-revision-label">
                  {t("chat.revisionPager", {
                    current: activeRevision,
                    total: revisionCount,
                  })}
                </span>
                <TooltipButton
                  className="copy-btn icon revision-nav"
                  tooltip={t("chat.revisionNext")}
                  ariaLabel={t("chat.revisionNext")}
                  disabled={isRunning || activeRevision >= revisionCount}
                  onClick={() =>
                    void activateMessageRevision(
                      message.id,
                      Math.min(revisionCount, activeRevision + 1),
                    )
                  }
                >
                  <IconChevronRight size={13} />
                </TooltipButton>
              </div>
            ) : null}
            {hasAnswer ? <CopyButton text={message.content} label={copyLabel} /> : null}
            {editableUserMessage && !unavailable ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={editLabel}
                ariaLabel={editLabel}
                disabled={isRunning || loadingEdit}
                onClick={() => void beginEdit()}
              >
                <IconPencil size={13} />
              </TooltipButton>
            ) : null}
            {editableUserMessage ? (
              <TooltipButton
                className="copy-btn icon danger"
                tooltip={deleteLabel}
                ariaLabel={deleteLabel}
                disabled={isRunning}
                onClick={() => void deleteMessage(message.id)}
              >
                <IconTrash size={13} />
              </TooltipButton>
            ) : null}
            {localToolsAllowed ? <TooltipButton
              className="copy-btn icon"
              tooltip={quoteLabel}
              ariaLabel={quoteLabel}
              disabled={!editSeed}
              onClick={() =>
                quoteMessageIntoComposer({
                  title: sessionTitle,
                  text: editSeed,
                  // The rendered selection is recovered as Markdown, so a quoted
                  // formula keeps its TeX and a quoted table keeps its rows
                  // (ADR message-quotes-and-side-chats / D-LOCAL-selection-overlay).
                  selection: selectionMarkdownWithinRow(message.id),
                })
              }
            >
              <IconQuote size={13} />
            </TooltipButton> : null}
            {localToolsAllowed ? <TooltipButton
              className="copy-btn icon"
              tooltip={sideChatLabel}
              ariaLabel={sideChatLabel}
              disabled={isRunning}
              onClick={() => void openSideChat(message.id)}
            >
              <IconChat size={13} />
            </TooltipButton> : null}
            {slotUser && <ActionSlotSide slot="userAction" side="right" message={slotUser} hasAttachments={Boolean(message.attachments?.length)} />}
          </div>
        ) : null}
      </div>
    </div>
  );
});
