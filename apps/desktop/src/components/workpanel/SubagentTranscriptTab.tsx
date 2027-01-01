import { Fragment, useLayoutEffect, useMemo, useRef } from "react";
import { liveSubagentOutcome } from "../../lib/subagent-live";
import { SubagentIssueNotice } from "../../features/chat/transcript/SubagentIssueNotice";
import { useTranslation } from "react-i18next";
import { AssistantTurnBody } from "../../features/chat/transcript/AssistantTurnBody";
import { CompactionRow } from "../../features/chat/transcript/CompactionRow";
import { CompactionDisclosureProvider } from "../../features/chat/transcript/compaction-disclosure";
import { CollapsibleUserText } from "../../features/chat/transcript/CollapsibleUserText";
import { TranscriptDisclosureProvider } from "../../features/chat/transcript/disclosure";
import { delegateAgentName, delegateModelId } from "../../features/chat/transcript/model";
import { MessageMeta } from "../../features/chat/transcript/shared";
import { SubagentDetail, SubagentFailureCard } from "../../features/chat/transcript/SubagentDetail";
import { SubagentGuidanceMessage } from "../../features/chat/transcript/SubagentGuidanceMessage";
import { SubagentSupervision, useSubagentExecution } from "../../features/chat/transcript/SubagentSupervision";
import { useFollowScroll } from "../../hooks/use-follow-scroll";
import { useSubagentTranscriptView } from "../../hooks/use-subagent-transcript-view";
import { useTranscriptSearchFocus } from "../../hooks/use-transcript-search-focus";
import type { AssistantActivityItem } from "../../lib/assistant-turns";
import { DisclosureAnchorContext } from "../../lib/disclosure-anchor-context";
import { delegationIdForMessage, type SubagentPanelSelection } from "../../lib/subagent-panel";
import { collectDelegationResults, collectDelegationStatuses, collectDelegationTimings, subagentOutcome } from "../../lib/subagent-topology";
import { useLiveSubagentIndex } from "../../features/chat/subagents/live-subagents-store";
import { buildSubagentTranscript, subagentReplyUsage } from "../../lib/subagent-transcript";
import { TranscriptSearchContext } from "../../lib/transcript-search-context";
import { SlotSessionProvider } from "../../plugins/renderer-slots/use-slots";
import { useAppStore } from "../../stores/app-store";
import { IconArrowDown } from "../icons";
import { TooltipButton } from "../ui";
import { SubagentGuideComposer } from "./SubagentGuideComposer";

type Props = { delegationId: string; selection?: SubagentPanelSelection };

export function SubagentTranscriptTab({ delegationId, selection }: Props) {
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const sessionId = selection?.sessionId ?? activeSessionId ?? "";
  return (
    <SlotSessionProvider sessionId={sessionId}>
      <TranscriptDisclosureProvider key={JSON.stringify([sessionId, delegationId])} sessionId={sessionId} delegationId={delegationId}>
        <CompactionDisclosureProvider visibleSessionId={sessionId}>
          <SubagentTranscriptSurface sessionId={sessionId} delegationId={delegationId} selection={selection} />
        </CompactionDisclosureProvider>
      </TranscriptDisclosureProvider>
    </SlotSessionProvider>
  );
}

function SubagentTranscriptSurface({ sessionId, delegationId, selection }: Props & { sessionId: string }) {
  const { t } = useTranslation();
  const transcript = useSubagentTranscriptView(sessionId, delegationId);
  const { messages } = transcript;
  const result = useMemo(() => buildSubagentTranscript(messages, delegationId), [messages, delegationId]);
  const selected = result?.selectedTurn;
  const execution = useSubagentExecution(selected?.call);
  const agentName = selected ? result?.agentName || delegateAgentName(selected.call) : "";
  const liveSubagents = useLiveSubagentIndex(sessionId);
  const { statuses, results, timings } = useMemo(() => {
    const turns = new Map(result?.turns.map((turn) => [turn.call.id, turn]));
    const items: AssistantActivityItem[] = [];
    for (const message of messages) {
      if (message.role !== "tool" || (message.parentToolCallId && message.toolName !== "TaskExecution")) continue;
      const turn = turns.get(message.id);
      items.push(turn
        ? { kind: "tool", message, delegate: { items: turn.rows } }
        : { kind: "tool", message });
    }
    return {
      statuses: collectDelegationStatuses(items, { liveSubagents }),
      results: collectDelegationResults(items),
      timings: collectDelegationTimings(items),
    };
  }, [messages, result, liveSubagents]);
  const recorded = selected ? subagentOutcome(selected.call, statuses) : undefined;
  const outcome = recorded === "running" && execution.summary ? liveSubagentOutcome(execution.summary) : recorded;
  const running = outcome === "running" && execution.live;
  const { scrollRef, contentRef, showJump, handleScroll, jumpToLatest, scheduleFollowScroll, releaseFollow, disclosureAnchorNotifier } = useFollowScroll();
  const initialPositionSet = useRef(false);
  const selectedPromptRef = useRef<HTMLDivElement>(null);
  const focus = transcript.focus;
  const searchTarget = focus && (!selection || focus.requestId === selection.searchRequestId)
    && result?.turns.some((turn) => turn.messages.some(({ id }) => id === focus.messageId))
    ? focus : null;
  useTranscriptSearchFocus({
    target: searchTarget,
    source: searchTarget ? messages.find(({ id }) => id === searchTarget.messageId)?.content ?? "" : "",
    scrollRef,
    contentRef,
    contentVersion: messages,
    onNavigate: releaseFollow,
  });

  const locateExecution = Boolean(selected && (selected.call !== result?.turns.at(-1)?.call || (selection && !running)));
  useLayoutEffect(() => {
    if (searchTarget) {
      initialPositionSet.current = true;
      return;
    }
    if (initialPositionSet.current || !selected || transcript.historyLoading) return;
    initialPositionSet.current = true;
    if (!locateExecution) return;
    const prompt = selectedPromptRef.current;
    const scroller = scrollRef.current;
    if (!prompt || !scroller) return;
    releaseFollow();
    scroller.scrollTop += prompt.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }, [locateExecution, releaseFollow, scrollRef, searchTarget, selected, transcript.historyLoading]);

  useLayoutEffect(() => { scheduleFollowScroll(); }, [messages, scheduleFollowScroll]);

  return (
    <DisclosureAnchorContext.Provider value={disclosureAnchorNotifier}>
      <TranscriptSearchContext.Provider value={searchTarget}>
        <section className="subagent-transcript-tab" aria-label={t("panel.subagent")} data-testid="subagent-transcript-tab">
          {selected && outcome ? <SubagentDetail
            message={selected.call}
            agentName={agentName}
            outcome={outcome}
            live={execution.live}
            phase={execution.phase}
            timing={timings.get(delegationIdForMessage(selected.call))}
          /> : null}
          <div className="subagent-transcript-viewport">
            <div
              ref={scrollRef}
              data-scroll-owner="follow"
              className="subagent-transcript-scroll"
              onScroll={handleScroll}
              role="log"
              aria-live="polite"
              aria-label={t("panel.subagent")}
              tabIndex={0}
            >
              <div ref={contentRef} className="subagent-transcript-list">
                {transcript.historyLoading || transcript.historyError ? (
                  <div className="subagent-transcript-empty" role="status">
                    {t(transcript.historyLoading ? "panel.subagentLoading" : "panel.subagentLoadError")}
                    {transcript.historyError ? <button type="button" onClick={transcript.retryHistory}>{t("panel.subagentRetry")}</button> : null}
                  </div>
                ) : null}
                {selected ? <SubagentSupervision message={selected.call} running={running} /> : null}
                {result ? result.turns.map((turn) => {
                  const turnOutcome = turn === selected && outcome ? outcome : subagentOutcome(turn.call, statuses);
                  const lastReply = turn.timeline.findLast((item) => item.kind === "reply");
                  const turnActive = turnOutcome === "running" && (turn.call === selected?.call
                    ? running : turn.messages.some((message) => message.status === "streaming"));
                  const id = delegationIdForMessage(turn.call);
                  const details = results.get(id);
                  const live = liveSubagents.get(id);
                  const code = details?.code || live?.errorCode || "";
                  const message = details?.message || live?.error || "";
                  const failure = code || message ? { code, message } : undefined;
                  const report = details?.report ?? live?.report;
                  const reportKind = details?.reportKind ?? live?.reportKind;
                  const answer = turn.messages.findLast(row => row.role === "assistant" && row.content.trim()
                    && (!report || row.content.trim() === report.trim()));
                  const separateReport = report && report !== message && !answer;
                  const meta = turnOutcome !== "running" && turnOutcome !== "unconfirmed" && (answer || separateReport)
                    ? <MessageMeta modelId={answer?.modelId || delegateModelId(turn.call)} responseModelId={answer?.responseModelId}
                        {...subagentReplyUsage(turn, turnOutcome, timings.get(id), details?.usage)} />
                    : null;
                  // 结算回执可能排在正文之后，统计跟随答复而不是最后一条工具。
                  const replyFooter = answer && meta ? { messageId: answer.id, content: meta } : undefined;
                  const showFailure = failure && turnOutcome !== "completed" && turnOutcome !== "running"
                    && !turn.rows.some(({ kind, message }) => kind === "answer" && message.error?.code === failure.code
                      && (!failure.message || message.error.message.trim() === failure.message));
                  return (
                    <Fragment key={turn.call.id}>
                      <div className="message-row user" ref={turn.call === selected?.call ? selectedPromptRef : undefined}>
                        <div className="message-col">
                          <div className="message-bubble">
                            <CollapsibleUserText messageId={turn.call.id} dir="auto">
                              {turn.task || t("panel.subagentTaskEmpty")}
                            </CollapsibleUserText>
                          </div>
                        </div>
                      </div>
                      {turn.timeline.map((item) => item.kind === "compaction" ? (
                        <CompactionRow key={item.mark.id} mark={item.mark} />
                      ) : item.kind === "guidance" ? (
                        <SubagentGuidanceMessage key={item.id} guide={item.guide} messageId={item.id} />
                      ) : (
                        <div className="message-row assistant assistant-turn" key={`reply-${item.entry.id}`}>
                          <div className="message-col">
                            <AssistantTurnBody entry={item.entry} outcome={item === lastReply ? turnOutcome : undefined}
                              defaultProcessOpen replyFooter={replyFooter}
                              isActive={turnActive && item === turn.timeline.at(-1)} />
                          </div>
                        </div>
                      ))}
                      <SubagentIssueNotice delegationId={id} outcome={turnOutcome} />
                      {report && report !== message && (!answer || reportKind === "partial") ? (
                        <div className="subagent-result">
                          {reportKind === "partial" ? <strong>{t("chat.subagentPartialOutput")}</strong> : null}
                          {separateReport ? <div dir="auto" className="subagent-result-body selectable">{report}</div> : null}
                          {separateReport ? meta : null}
                        </div>
                      ) : null}
                      {showFailure ? <SubagentFailureCard outcome={turnOutcome} failure={failure} /> : null}
                    </Fragment>
                  );
                }) : !transcript.historyLoading && !transcript.historyError ? (
                  <div className="subagent-transcript-empty" role="status">{t("panel.subagentEmpty")}</div>
                ) : null}
              </div>
            </div>
            {showJump ? (
              <TooltipButton type="button" className="jump-latest-btn subagent-transcript-jump"
                tooltip={t("chat.scrollToBottom")} ariaLabel={t("chat.scrollToBottom")} onClick={jumpToLatest}>
                <IconArrowDown size={14} />
              </TooltipButton>
            ) : null}
          </div>
          {selected ? <SubagentGuideComposer
            key={JSON.stringify([execution.sessionId, execution.delegationId, execution.execution])}
            sessionId={execution.sessionId}
            delegationId={execution.delegationId}
            execution={execution.execution}
            running={running}
            stopping={execution.phase === "stopping"}
            agentName={agentName}
            messages={messages}
          /> : null}
        </section>
      </TranscriptSearchContext.Provider>
    </DisclosureAnchorContext.Provider>
  );
}
