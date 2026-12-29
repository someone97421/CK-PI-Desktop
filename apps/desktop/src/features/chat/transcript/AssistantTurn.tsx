import {
  memo,
  useContext,
  useMemo,
  useRef,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { useTranslation } from "react-i18next";
import type { AgentActivity } from "@pi-desktop/shared";
import { compactionMarksEqual } from "../../../lib/transcript-compaction";
import { CompactionRow } from "./CompactionRow";
import {
  transcriptEntryReadingId,
  type AssistantTurnEntry,
  type TranscriptEntry,
} from "../../../lib/assistant-turns";
import { sessionAllows } from "../../../lib/remote-session-safety";
import { useHasMessageEntries, useSlotSessionId } from "../../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../../stores/app-store";
import { TranscriptReadOnlyContext } from "./context";
import { selectionMarkdownWithinRow } from "../../../lib/selection-quote";
import { selectionAnnotationAnchorWithinRow } from "../../../lib/response-annotation-anchor";
import { PluginInlineSlot } from "../../../components/PluginInlineSlot";
import { inlineTurnTools } from "../../../lib/inline-turn-tools";
import { TurnFilePathsContext, turnFilePaths } from "../../../lib/turn-file-links";
import { IconQuote, IconChat } from "../../../components/icons";
import { useExpertsStore } from "../../experts/experts-store";
import { IconBranch, IconReview } from "../../../components/icons";
import { TooltipButton } from "../../../components/ui";
import {
  CopyButton,
  MessageMeta,
  MessageTimestamp,
} from "./shared";
import { activityItemsEqual, RunActivityIndicator } from "./ActivityGroup";
import { MessageRow } from "./MessageRow";
import { assistantTurnMenuItems } from "./menu-items";
import {
  useChatTextActions,
  useTranscriptMenu,
} from "./TranscriptMenu";
import {
  getAssistantTurnSummary,
  getRequestSummary,
  getAssistantTurnContent,
  reuseReferences,
} from "../../../lib/transcript-summary";
import { AssistantTurnBody } from "./AssistantTurnBody";
import { useRequestUsage } from "./useRequestUsage";
import { ActionSlotSide } from "./ActionBarSlots";
import { EntryExtraStack } from "./EntryExtraStack";
import { TurnChangesCard } from "./TurnChangesCard";
import { slotMessage } from "../../../plugins/renderer-slots/slot-message";

type AssistantTurnProps = {
  entry: AssistantTurnEntry;
  isActive: boolean;
  delegationsLive?: boolean;
  runtimeActivity?: AgentActivity;
};

function assistantTurnPropsEqual(
  previous: AssistantTurnProps,
  next: AssistantTurnProps,
) {
  if (previous.isActive !== next.isActive || previous.delegationsLive !== next.delegationsLive || previous.runtimeActivity !== next.runtimeActivity) return false;
  if (previous.entry === next.entry) return true;
  if (
    previous.entry.id !== next.entry.id ||
    previous.entry.anchorId !== next.entry.anchorId ||
    previous.entry.task !== next.entry.task ||
    previous.entry.continues !== next.entry.continues ||
    previous.entry.requestTotalTokens !== next.entry.requestTotalTokens ||
    previous.entry.earlierSegments !== next.entry.earlierSegments ||
    previous.entry.reports !== next.entry.reports ||
    previous.entry.sourceMessages !== next.entry.sourceMessages ||
    previous.entry.modelMessages !== next.entry.modelMessages ||
    previous.entry.finalMessageId !== next.entry.finalMessageId ||
    previous.entry.parts.length !== next.entry.parts.length
  ) {
    return false;
  }
  if (previous.entry.parts === next.entry.parts) return true;
  return previous.entry.parts.every((part, index) => {
    const nextPart = next.entry.parts[index];
    if (part === nextPart) return true;
    if (part.kind !== nextPart.kind) return false;
    if (part.kind === "compaction" && nextPart.kind === "compaction") {
      return compactionMarksEqual(part.mark, nextPart.mark);
    }
    if (part.kind === "message" && nextPart.kind === "message") {
      return part.message === nextPart.message;
    }
    if (part.kind === "activity" && nextPart.kind === "activity") {
      return (
        part.endedAt === nextPart.endedAt &&
        part.items.length === nextPart.items.length &&
        (part.items === nextPart.items || part.items.every((item, itemIndex) =>
          activityItemsEqual(item, nextPart.items[itemIndex]),
        ))
      );
    }
    return false;
  });
}

/** Compare the data that can change a transcript row's rendered output. */
export function transcriptEntryEqual(
  previous: TranscriptEntry,
  next: TranscriptEntry,
): boolean {
  if (previous === next) return true;
  if (previous.kind !== next.kind) return false;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message;
  }
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return compactionMarksEqual(previous.mark, next.mark);
  }
  if (previous.kind === "assistant-turn" && next.kind === "assistant-turn") {
    return assistantTurnPropsEqual(
      { entry: previous, isActive: false },
      { entry: next, isActive: false },
    );
  }
  return false;
}

export function TranscriptEntryView({
  entry,
  isRunning,
  isActive,
  delegationsLive,
  runtimeActivity,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  delegationsLive?: boolean;
  runtimeActivity?: AgentActivity;
}) {
  if (entry.kind === "assistant-turn") {
    return (
      <AssistantTurn
        entry={entry}
        isActive={isActive}
        delegationsLive={delegationsLive}
        runtimeActivity={runtimeActivity}
      />
    );
  }
  if (entry.kind === "compaction") {
    return <CompactionRow mark={entry.mark} />;
  }
  return (
    <>
      <MessageRow message={entry.message} isRunning={isRunning} readingAnchor />
      {runtimeActivity?.phase === "steering-pending" && <RunActivityIndicator activity={runtimeActivity} />}
    </>
  );
}

function transcriptEntryKey(entry: TranscriptEntry): string {
  if (entry.kind === "compaction") return entry.mark.id;
  if (entry.kind === "assistant-turn") return entry.id;
  return entry.message.id;
}

type TranscriptHistoryProps = {
  entries: TranscriptEntry[];
  isRunning: boolean;
  liveDelegations?: ReadonlyMap<string, true>;
  /** The running session's live turn, when it renders inside the history list (#1949). */
  liveTurnId?: string;
  activeEntries?: ReadonlySet<string>;
  pendingSteering?: Extract<AgentActivity, { phase: "steering-pending" }>;
};

/**
 * Keep the completed transcript out of the streaming reconciliation path.
 * The projection is still rebuilt for correctness, but React can now bail out
 * before walking every historical row when only the active tail changed. A
 * live turn that is not the tail entry still renders active via `liveTurnId`;
 * its streaming rows rebuild the projection anyway, so the bail-out only ever
 * skips settled rows.
 */
export const TranscriptHistory = memo(function TranscriptHistory({
  entries,
  isRunning,
  liveDelegations,
  liveTurnId,
  activeEntries,
  pendingSteering,
}: TranscriptHistoryProps) {
  return (
    <>
      {entries.map((entry) => (
        <TranscriptEntryView
          key={transcriptEntryKey(entry)}
          entry={entry}
          isRunning={isRunning}
          isActive={entry.kind === "assistant-turn" && (activeEntries?.has(entry.id) ?? entry.id === liveTurnId)}
          delegationsLive={entry.kind === "assistant-turn" && liveDelegations?.has(entry.id)}
          runtimeActivity={entry.kind === "message" && entry.message.id === pendingSteering?.messageId ? pendingSteering : undefined}
        />
      ))}
    </>
  );
}, (previous, next) => {
  if (
    previous.isRunning !== next.isRunning ||
    previous.pendingSteering !== next.pendingSteering ||
    previous.liveDelegations !== next.liveDelegations ||
    previous.liveTurnId !== next.liveTurnId ||
    previous.activeEntries !== next.activeEntries ||
    previous.entries.length !== next.entries.length
  ) {
    return false;
  }
  if (previous.entries === next.entries) return true;
  return previous.entries.every((entry, index) =>
    transcriptEntryEqual(entry, next.entries[index]),
  );
});

export const TranscriptTail = memo(function TranscriptTail({
  entry,
  isRunning,
  isActive,
  runtimeActivity,
}: {
  entry: TranscriptEntry;
  isRunning: boolean;
  isActive: boolean;
  runtimeActivity?: AgentActivity;
}) {
  return (
    <TranscriptEntryView
      entry={entry}
      isRunning={isRunning}
      isActive={isActive}
      runtimeActivity={runtimeActivity}
    />
  );
}, (previous, next) =>
  previous.isRunning === next.isRunning &&
  previous.isActive === next.isActive &&
  previous.runtimeActivity === next.runtimeActivity &&
  transcriptEntryEqual(previous.entry, next.entry)
);

export const AssistantTurn = memo(function AssistantTurn({
  entry,
  isActive,
  delegationsLive,
  runtimeActivity,
}: AssistantTurnProps) {
  const { t } = useTranslation();
  const openTranscriptMenu = useTranscriptMenu();
  const { copyText, selectText } = useChatTextActions();
  const retryAssistantMessage = useAppStore((s) => s.retryAssistantMessage);
  const forkAssistantMessage = useAppStore((s) => s.forkAssistantMessage);
  const annotateLabel = t("chat.annotate");
  const sideChatLabel = t("chat.startSideChat");
  const openSideChat = useAppStore((s) => s.openSideChat);
  const openResponseAnnotationEditor = useAppStore(
    (s) => s.openResponseAnnotationEditor,
  );
  const transcriptReadOnly = useContext(TranscriptReadOnlyContext);
  // The host refuses a fork while the source turn is still running, so the
  // affordance is disabled rather than silently doing nothing.
  const paneSessionId = useSlotSessionId();
  const unavailable = useExpertsStore((state) => state.resolutions[paneSessionId]?.status === "unavailable");
  const session = useAppStore((s) => s.sessions.find((item) => item.id === paneSessionId));
  const canEditMessages = sessionAllows(session ?? (paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined), "canEditMessages");
  const localToolsAllowed = sessionAllows(session ?? (paneSessionId.startsWith("remote:") ? { id: paneSessionId } : undefined), "canUseLocalTools");
  const sessionRunning = useAppStore((s) => s.runningSessions[paneSessionId] === true);
  const task = entry.task;
  const settledTask = task && task.status !== "running" ? task : undefined;
  const summary = getAssistantTurnSummary(entry);
  const messages = summary.messages;
  const hasError = summary.hasError;
  const { actionMessage } = summary;
  const request = getRequestSummary(entry);
  const { metaMessage, latestUsageMessage } = request;
  const totals = useRequestUsage(paneSessionId, entry, request);
  const { usage, mainUsage, streamRate } = totals;
  const modelSource = metaMessage?.modelId ? metaMessage : latestUsageMessage;
  const modelId = modelSource?.modelId;
  const responseModelId = modelSource?.responseModelId;
  const complete = task
    ? task.status === "completed" && summary.hasContent && Boolean(actionMessage)
    : !entry.continues && !isActive && !summary.hasError && summary.hasContent && Boolean(actionMessage);
  // A live reply is joined only on menu/copy demand. Finished reply plugins
  // still receive exactly the text that the completed turn's Copy action uses.
  const content = useMemo(
    () => complete ? getAssistantTurnContent(entry) : "",
    [complete, entry],
  );
  const hasActions = useHasMessageEntries("assistantAction");
  const hasExtras = useHasMessageEntries("entryExtra");
  const hasAttachments = Boolean(actionMessage?.attachments?.length);
  const slotReply = useMemo(() => complete && actionMessage && (hasActions || hasExtras)
    ? slotMessage("assistant", { ...actionMessage, content }) : undefined,
  [complete, actionMessage, content, hasActions, hasExtras]);
  const streaming = !settledTask && isActive && summary.streaming;
  /*
    The turn owns the menu for its whole subtree, the answer rows it renders
    included: Regenerate and Branch act on the turn's answer message, so a menu
    owned by a single message part could not offer them honestly.
  */
  const onContextMenu = (event: ReactMouseEvent<HTMLDivElement>) => {
    openTranscriptMenu(event, {
      label: t("chat.messageMenu"),
      items: assistantTurnMenuItems({
        t,
        answer: complete ? content : getAssistantTurnContent(entry),
        selectTarget:
          [
            ...event.currentTarget.querySelectorAll<HTMLElement>(
              ".message-bubble",
            ),
          ].at(-1) ?? null,
        complete: complete && Boolean(actionMessage) && canEditMessages && !transcriptReadOnly && !sessionRunning,
        actions: { copyText, selectText },
        onRegenerate: unavailable ? undefined : () => {
          if (actionMessage) void retryAssistantMessage(actionMessage.id);
        },
        onBranch: () => {
          if (actionMessage) void forkAssistantMessage(actionMessage.id);
        },
      }),
    });
  };

  const changeToolsRef = useRef(request.changeTools);
  const changeTools = reuseReferences(changeToolsRef.current, request.changeTools);
  changeToolsRef.current = changeTools;
  const filePaths = useMemo(() => turnFilePaths(changeTools), [changeTools]);
  const toolsRef = useRef(request.tools);
  const tools = reuseReferences(toolsRef.current, request.tools);
  toolsRef.current = tools;
  const inlineTurns = useMemo(() => inlineTurnTools(tools), [tools]);

  return (
    <div
      className={`message-row assistant assistant-turn${streaming ? " streaming" : ""}`}
      data-minimap-id={entry.anchorId}
      data-reading-anchor={transcriptEntryReadingId(entry)}
      data-row-role="assistant"
      onContextMenu={onContextMenu}
      role="article"
      aria-label={t("chat.assistantMessage")}
    >
      <div className="message-col">
        <TurnFilePathsContext.Provider value={filePaths}>
          <AssistantTurnBody entry={entry} isActive={isActive} delegationsLive={delegationsLive} runtimeActivity={runtimeActivity}
            requestUsage={usage} usageIncomplete={totals.incomplete} />
        </TurnFilePathsContext.Provider>
        {/* Mounted with the reply slots, so a streaming turn never grows it;
            plugin entry extras stay beneath it. */}
        {complete && actionMessage ? <TurnChangesCard tools={changeTools} /> : null}
        {!entry.continues && !isActive && (!task || settledTask) && (metaMessage || usage) ? (
          <MessageMeta
            modelId={modelId}
            responseModelId={responseModelId}
            usage={usage}
            mainUsage={mainUsage}
            usageByModel={totals.usageByModel}
            legacyUsage={totals.legacyUsage}
            streamRate={streamRate}
          />
        ) : null}
        {(content || hasError) && actionMessage && !transcriptReadOnly ? (
          <div className="message-actions">
            <MessageTimestamp createdAt={actionMessage.createdAt} />
            {hasActions && slotReply && <ActionSlotSide slot="assistantAction" side="left" message={slotReply} hasAttachments={hasAttachments} />}
            {complete ? (
              <CopyButton text={content} label={t("chat.copy")} />
            ) : null}
            {complete && canEditMessages ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={t("chat.forkResponse")}
                ariaLabel={t("chat.forkResponse")}
                disabled={sessionRunning}
                onClick={() => void forkAssistantMessage(actionMessage.id)}
              >
                <IconBranch size={13} />
              </TooltipButton>
            ) : null}
            {complete && canEditMessages && !unavailable ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={t("chat.retry")}
                ariaLabel={t("chat.retry")}
                onClick={() => void retryAssistantMessage(actionMessage.id)}
              >
                <IconReview size={13} />
              </TooltipButton>
            ) : null}
            {complete && localToolsAllowed ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={annotateLabel}
                ariaLabel={annotateLabel}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => {
                  // An annotation is a response concept (D-LOCAL-response-annotations): the selection
                  // when there is one, the whole answer otherwise. The excerpt
                  // is read before the editor takes focus. A turn without an
                  // anchor has no row to annotate.
                  if (!entry.anchorId) return;
                  const selection = selectionMarkdownWithinRow(entry.anchorId);
                  openResponseAnnotationEditor({
                    messageId: entry.anchorId,
                    text: selection || content,
                    anchor: selectionAnnotationAnchorWithinRow(entry.anchorId),
                  });
                }}
              >
                <IconQuote size={13} />
              </TooltipButton>
            ) : null}
            {complete && localToolsAllowed ? (
              <TooltipButton
                className="copy-btn icon"
                tooltip={sideChatLabel}
                ariaLabel={sideChatLabel}
                disabled={sessionRunning}
                onClick={() => void openSideChat(actionMessage.id)}
              >
                <IconChat size={13} />
              </TooltipButton>
            ) : null}
            {hasActions && slotReply && <ActionSlotSide slot="assistantAction" side="right" message={slotReply} hasAttachments={hasAttachments} />}
          </div>
        ) : null}
        {hasExtras && slotReply ? (
          <EntryExtraStack message={slotReply} hasAttachments={hasAttachments} task={{
            messageIds: (entry.sourceMessages ?? messages).map((message) => message.id),
            settled: Boolean(settledTask),
          }} />
        ) : null}
        {localToolsAllowed && paneSessionId && !session?.remoteWorkspace && !transcriptReadOnly &&
          inlineTurns.map(({ turnId, toolNames }) => (
            <TurnInlineSlot key={turnId} sessionId={paneSessionId} turnId={turnId} toolNames={toolNames} />
          ))}
      </div>
    </div>
  );
}, assistantTurnPropsEqual);

function TurnInlineSlot({ sessionId, turnId, toolNames }: {
  sessionId: string; turnId: string; toolNames: ReadonlySet<string>;
}) {
  const context = useMemo(() => ({ sessionId, turnId }), [sessionId, turnId]);
  return <PluginInlineSlot slot="chat.turn" context={context} toolNames={toolNames} />;
}
