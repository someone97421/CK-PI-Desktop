import { sessionSubagentsEnabled, setSessionSubagentsEnabled } from "../runtime/session-subagents";
import {
  backgroundContinuationOrigin,
  backgroundBatchCompletionMessage,
  type ContinuationCircuitBreaker,
} from "../runtime/background-continuations";
import { assertReportCurrent, persistTaskReport, recordPromptReceipt, type DeliveryView } from "../runtime/subagent-handoff";
import { stopBackgroundWorkOrThrow } from "../runtime/background-stop";
import { expandMcpInvocation } from "../composer-mcp";
import { IPC, ErrorCodes, compactionRecordId, composeMentionPrompt, isRpcTimeoutError, isGlobalPermissionMode, type AgentEventEnvelope, type AgentPromptRequest, type AgentQueueSteerRequest, type AgentSteerRequest, type UiMessage, type AgentQueuePushRequest, type AgentStopRequest, type AgentStopSubagentsRequest, type AskToolResolution, type GlobalPermissionMode, type MessageUsage, type PlanExecutionFinishStatus, type PlanResolutionResult, type PlanResolveRequest, type VoiceOrigin } from "@pi-desktop/shared";
import type { SessionConfigurationQueue } from "../runtime/session-configuration";
import type { FinishTurn } from "../runtime/plans";
import { modeContinuationOrigin, type ModeRunCoordinator, type PreparedModeTurn } from "../runtime/mode-runs";
import { pluginDelivery, type PluginTasks } from "../runtime/plugin-tasks";
import { toSidecarModeDefinition } from "../runtime/mode-sidecar-definition";
import { expandSlashInvocation, visionFromModelConfig, type ComposerTemplate } from "@pi-desktop/agent-runtime";
import { mediaCapabilitiesForProvider } from "@pi-desktop/agent-runtime";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { AgentStatus, AudioUnderstanding, VideoUnderstanding, MediaInputCapabilities, SessionThinkingLevel } from "@pi-desktop/shared";
import type { RuntimeProviderConfig } from "@pi-desktop/agent-runtime";
import { appendPromptFallbackPaths, durableUserMessageId, preparePromptAttachments, type PreparedPromptAttachment } from "../prompt-attachments";
import { composerReferences, resolveSessionReferences, withReferenceStatus } from "../session-references";
import { resolvePromptAgentMentions } from "../agent-mentions";
import { PERMISSION_CEILING_UNAVAILABLE, assertTurnCeilingRecorded, executionFromResponse, isPermissionCeiling, resolveSessionMessageInput, sessionMessageIdForPrompt, turnCeilingParams, type TurnClaim } from "@pi-desktop/host-runtime";
import type { AgentExtensionBridge } from "../agent-extensions";
import { PROMOTED_PROMPT, TRUSTED_AGENT_HOST_MESSAGE_ID, TRUSTED_STEERING_DELIVERY, STEERING_OUTCOME_UNKNOWN, type AgentHostBridge } from "../agent-host-bridge";
import { goalPromptMode, goalStartRequested } from "../runtime/goal-start";
import { isAgentLikeMode, type RemoteWorkspace } from "@pi-desktop/shared";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import { commandMentions, composerProject, expandSteeringSkills, turnSkillCatalog, type ComposerCommandService, type TurnSkillSources } from "./composer-ipc";
import type { IpcRegistrar } from "./types";
import type { SubagentSnapshotStore } from "../runtime/subagent-snapshot-store";
import type { SubagentGuideRequest } from "@pi-desktop/shared";
import { associateConnectorQueueRun, connectorQueueForRequest, isAutomationRequest, isConnectorRequest } from "../runtime/user-message-provenance";
import type { PluginSessionUserMessagePersisted } from "@pi-desktop/plugin-sdk";
import type { ExpertServices } from "../experts";

import { getSessionCompactionModel, setSessionCompactionModel, type SessionCompactionModel } from "../runtime/session-compaction-models";
export type AgentIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  logger: Pick<Logger, "app">;
  agentExtensions: AgentExtensionBridge;
  cancelSessionTools: (sessionId: string, reason?: string) => void;
  persistenceOutbox: PersistenceOutbox;
  dataDir: string;
  subagentSnapshots: SubagentSnapshotStore;
  activeTurns: Map<string, string>;
  completionNoticeTurns: Set<string>;
  recordTurnStart: (sessionId: string, turnId: string) => void;
  observePersistedUserMessage?: (input: PluginSessionUserMessagePersisted, content?: string) => void;
  pluginTasks?: PluginTasks;
  scheduledRunsBySession?: ReadonlyMap<string, string>;
  /** Whether the named turn can still start or steer host work. */
  isTurnDispatchable: (sessionId: string, turnId: string | null | undefined) => boolean;
  activeTurnUsages: Map<string, MessageUsage>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  resolveAgentRuntimeLaunch: (...args: any[]) => Promise<any>;
  sessionConfiguration?: SessionConfigurationQueue;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  finishTurn: FinishTurn;
  /**
   * Record a cancellation before the cancel request is issued, so a terminal
   * event arriving while it is in flight cannot restate the abort as a
   * completion. A session without a live turn locks nothing.
   */
  lockAbortReason: (sessionId: string, turnId: string | null | undefined) => void;
  finishApprovedExecution: (executionId: string, status: PlanExecutionFinishStatus, errorCode?: string) => Promise<void>;
  dispatchApprovedPlan: (execution: unknown) => Promise<void>;
  dispatchExecutionForProposal: (proposalId: string) => Promise<void>;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  optionalWorkspaceRoot: () => Promise<string | null>;
  composerCommandService: Pick<ComposerCommandService, "buildComposerCommands">;
  turnSkillSources: TurnSkillSources;
  loadComposerTemplatesCached: (root: string | null) => Promise<ComposerTemplate[]>;
  /** Staged mode runs: claim before the sidecar starts a turn (ADR mode-definitions). */
  modeRuns: Pick<ModeRunCoordinator, "definitionForPrompt" | "canContinue" | "prepareTurn" | "abandonTurn" | "replaceGoal" | "resetGoalInput">;
  expertServices?: ExpertServices;
  continuationCircuitBreaker?: ContinuationCircuitBreaker;
  subagentContinuations?: DeliveryView;
  onBackgroundWorkDrained?: (sessionId: string) => void;
};

function rejectNativeAgentOperation(sessionId: string): void {
  if (sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error("Operation is unsupported for native Pi sessions"), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseVoiceOrigin(value: unknown): VoiceOrigin | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  const origin = value as Record<string, unknown>;
  const keys = Object.keys(origin);
  if (
    keys.length !== 2 ||
    !keys.includes("callId") ||
    !keys.includes("operationId") ||
    typeof origin.callId !== "string" || !origin.callId.trim() || origin.callId.length > 128 ||
    typeof origin.operationId !== "string" || !origin.operationId.trim() || origin.operationId.length > 128
  ) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  return { callId: origin.callId, operationId: origin.operationId };
}

/** Register prompt, agent lifecycle, queue, approval and plan channels. */
export function registerAgentIpc({
  registrar,
  getHost,
  getSidecar,
  getAgentHostBridge,
  logger,
  agentExtensions,
  cancelSessionTools,
  persistenceOutbox,
  dataDir,
  subagentSnapshots,
  activeTurns,
  completionNoticeTurns,
  recordTurnStart,
  observePersistedUserMessage,
  pluginTasks,
  scheduledRunsBySession,
  isTurnDispatchable,
  activeTurnUsages,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  resolveAgentRuntimeLaunch,
  acquireSessionOperation,
  sessionConfiguration,
  finishTurn,
  lockAbortReason,
  finishApprovedExecution,
  dispatchApprovedPlan,
  dispatchExecutionForProposal,
  emitAgentEvent,
  setNotificationViewingSessionId,
  optionalWorkspaceRoot,
  composerCommandService,
  turnSkillSources,
  loadComposerTemplatesCached,
  modeRuns,
  expertServices,
  continuationCircuitBreaker,
  subagentContinuations,
  onBackgroundWorkDrained,
}: AgentIpcDependencies): void {
  // Sessions with a manual compaction request in flight. The session
  // operation is released before the sidecar call so Stop stays live; this
  // mark is what keeps a queued prompt from starting against a compacting
  // runtime (issue #2289).
  const compactingSessions = pluginTasks?.compactingSessions ?? new Set<string>();
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  type Enhancement = { provider: RuntimeProviderConfig; thinkingLevel: SessionThinkingLevel; prompt: string; contextTurns: number };
  const pendingMedia = new Map<string, { sessionId: string; turnId: string; status?: AgentStatus; cancelled: boolean }>();
  function runtimeAttachments(prepared: PreparedPromptAttachment[]) {
    return prepared.filter(item => item.inlineData || item.mediaRef || item.message.lineRange || item.enhancementRef)
      .map(({ message, inlineData, mediaRef, fallbackPath, pointingImages }) => ({
        path: message.ref, name: message.name, kind: message.kind,
        mimeType: message.mimeType, size: message.size, data: inlineData, mediaRef,
        ...(pointingImages && { pointingImages }),
        ...(mediaRef && message.kind === "file" ? { mediaSourcePath: fallbackPath } : {}),
        audioUnderstanding: message.audioUnderstanding, videoUnderstanding: message.videoUnderstanding,
        ...(message.voiceTranscript && { voiceTranscript: message.voiceTranscript }),
        ...(message.lineRange ? { lineRange: message.lineRange } : {}),
        ...(message.inlinePath ? { inlinePath: message.inlinePath } : {}),
      }));
  }
  async function enhanceAttachments(runtime: AgentSidecar, prepared: PreparedPromptAttachment[],
    sessionId: string, turnId: string, content: string,
    audioEnhancement?: Enhancement, videoEnhancement?: Enhancement) {
    const targets = prepared.filter(item => item.enhancementRef);
    if (!targets.length) return;
    const requestId = randomUUID();
    const since = Date.now();
    const kinds = new Set(targets.map(item => item.message.mimeType?.startsWith("video/") ? "video" : "audio"));
    const status: AgentStatus | undefined = audioEnhancement || videoEnhancement ? {
      sessionId, isRunning: true, currentTurnId: turnId, pendingToolConfirmations: 0,
      activity: { phase: "starting", since, understandingMedia: kinds.size > 1 ? "mixed" : kinds.has("video") ? "video" : "audio" },
    } : undefined;
    const job = { sessionId, turnId, status, cancelled: false };
    pendingMedia.set(requestId, job);
    try {
      if (status) emitAgentEvent({ sessionId, turnId, ts: since, event: { type: "status", status } });
      let text = content;
      for (const { message } of prepared) if (message.inlinePath) text = text.replace(message.inlinePath, "");
      const results = await runtime.call<((AudioUnderstanding & { transcript?: string }) | VideoUnderstanding | { sizeError: string })[]>("agent.prepareMedia", {
        sessionId, requestId, scratchDir: join(dataDir, "scratch", sessionId), text: text.trim(),
        ...(status ? { audioEnhancement, videoEnhancement } : { expectedTurnId: turnId }),
        clips: targets.map(({ enhancementRef, message, pointingImages }) => ({
          mediaRef: enhancementRef, name: message.name, ...(pointingImages && { pointingImages }),
        })),
      });
      if (job.cancelled) throw new Error("已取消媒体理解");
      if (results.length !== targets.length) throw new Error("媒体理解结果不完整");
      results.forEach((result, index) => {
        const { message } = targets[index];
        if ("sizeError" in result) {
          delete targets[index].enhancementRef;
          message.text = result.sizeError;
          return;
        }
        if ("videoId" in result && message.mimeType?.startsWith("video/")) message.videoUnderstanding = result;
        else if ("audioId" in result && message.mimeType?.startsWith("audio/")) {
          const { transcript, ...understanding } = result;
          message.audioUnderstanding = understanding;
          if (transcript) message.voiceTranscript = { text: transcript, source: "enhancement" };
        } else throw new Error("媒体理解结果与附件类型不符");
      });
    } catch (error) {
      if (status) emitAgentEvent({ sessionId, turnId, ts: Date.now(), event: { type: "status",
        status: { sessionId, isRunning: false, pendingToolConfirmations: 0 } } });
      if (job.cancelled) throw Object.assign(new Error("已取消媒体理解"), { errorCode: "TURN_ABORTED" });
      throw error;
    } finally {
      pendingMedia.delete(requestId);
    }
  }
  // 发送准备阶段持有会话锁，必须在等待锁之前取消模型请求。
  function cancelMedia(runtime: AgentSidecar, sessionId: string, turnId?: string) {
    for (const [requestId, job] of pendingMedia) {
      if (job.sessionId !== sessionId || (turnId && turnId !== job.turnId)) continue;
      job.cancelled = true;
      void runtime.call("agent.cancelMedia", { requestId }).catch(error => {
        logger.app("session", "warn", "取消媒体理解失败", { sessionId, data: String(error) });
      });
    }
  }
  let agentHostBridge: AgentHostBridge | null = null;
  const askResolutions = new Map<string, {
    sidecar: AgentSidecar;
    answers: string | undefined;
    promise: Promise<{ ok: boolean }>;
  }>();
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      agentHostBridge = getAgentHostBridge();
      return fn(...args);
    });
  };
  handle(IPC.invoke.sessionSubagents, async (req: { sessionId: string; enabled?: boolean }) => {
    if (typeof req?.sessionId !== "string" || !req.sessionId.trim()) throw new Error("sessionId is required");
    rejectNativeAgentOperation(req.sessionId);
    if (req.enabled !== undefined) {
      if (typeof req.enabled !== "boolean") throw new Error("enabled must be a boolean");
      setSessionSubagentsEnabled(req.sessionId, req.enabled);
    }
    return { enabled: sessionSubagentsEnabled(req.sessionId) };
  });

  handle(IPC.invoke.agentSteer, async (req: AgentSteerRequest) => {
    if (!host || !sidecar) throw new Error("backend unavailable");
    if (
      !req?.sessionId || typeof req.content !== "string" || !req.expectedTurnId ||
      (!req.content.trim() && !req.attachments?.length)
    ) {
      throw Object.assign(new Error("Steering input and expectedTurnId required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const deliveryId = (req as AgentSteerRequest & { [TRUSTED_STEERING_DELIVERY]?: unknown })[
      TRUSTED_STEERING_DELIVERY
    ];
    const trustedDeliveryId = typeof deliveryId === "string" ? deliveryId : undefined;
    const bridge = getAgentHostBridge();
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    if (!isTurnDispatchable(req.sessionId, req.expectedTurnId)) {
      throw Object.assign(new Error("The target turn has ended"), {
        errorCode: ErrorCodes.TURN_NOT_FOUND,
      });
    }
    if (expertServices?.confirmations.hasPendingConfirmation(req.sessionId)) {
      throw Object.assign(new Error("Resolve the pending Expert confirmation before steering"), { errorCode: ErrorCodes.EXPERT_CONFIRMATION_PENDING });
    }
    if (trustedDeliveryId !== undefined && !UUID_PATTERN.test(trustedDeliveryId)) {
      throw Object.assign(new Error("Invalid steering delivery ID"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const candidate = trustedDeliveryId ?? req.messageId ?? randomUUID();
    let releaseMessageId = bridge?.reserveTranscriptMessageId(req.sessionId, candidate, req.expectedTurnId,
      trustedDeliveryId !== undefined ? { steeringDelivery: true } : undefined);
    let dispatched = false;
    if (bridge && trustedDeliveryId !== undefined && !releaseMessageId) {
      throw Object.assign(new Error("Could not reserve the steering transcript message ID"), {
        errorCode: ErrorCodes.CONFLICT,
      });
    }
    try {
      if (trustedDeliveryId !== undefined) {
        // A promoted delivery's identity was minted server-side, but another
        // write could have claimed it before steering started. Refuse instead
        // of reusing a transcript id or silently re-keying the delivery.
        const [present, pending] = await Promise.all([
          host.call<{ contains?: boolean }>("session.containsMessage", {
            id: req.sessionId, messageId: trustedDeliveryId,
          }),
          persistenceOutbox.hasPendingMessage(req.sessionId, trustedDeliveryId),
        ]);
        if (present?.contains || pending) {
          throw Object.assign(new Error("Steering message ID already in use"), { errorCode: ErrorCodes.CONFLICT });
        }
      }
    const context = await sidecar.call<{ projectPath?: string; remoteWorkspace?: RemoteWorkspace; supportsVision: boolean; enhanceAudio?: boolean; enhanceVideo?: boolean } & MediaInputCapabilities>(
      "agent.steeringContext", { sessionId: req.sessionId, expectedTurnId: req.expectedTurnId },
    );
    const localProjectPath = context.remoteWorkspace || context.projectPath?.startsWith("remote-project:") ? undefined : context.projectPath;
    const mcpExpansion = /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(req.content, await composerCommandService.buildComposerCommands(localProjectPath ?? null, {
          remote: Boolean(context.remoteWorkspace),
        }), Boolean(req.attachments?.length)) : null;
    const session = await host.call<{ session?: { messages?: UiMessage[]; projectKey?: string; projectPath?: string; temporaryWorkspacePath?: string; remoteWorkspace?: RemoteWorkspace; mode?: string } }>("session.get", {
      id: req.sessionId, messageLimit: 1, contentLimit: 1,
    });
    const skill = mcpExpansion ? null : await expandSteeringSkills(req.content, composerCommandService, session.session, context.remoteWorkspace, turnSkillSources, { sessionId: req.sessionId, turnId: req.expectedTurnId });
    const steerContent = mcpExpansion?.expanded ?? skill?.expanded ?? req.content;
    const prepared = await preparePromptAttachments(
      dataDir, req.sessionId, localProjectPath, req.attachments ?? [],
      context.supportsVision, context, steerContent, context.enhanceAudio, context.enhanceVideo,
      session.session?.projectKey,
    );
    await enhanceAttachments(sidecar, prepared, req.sessionId, req.expectedTurnId, req.content);
    const sessionReferences = await resolveSessionReferences({
      host, logger, sessionId: req.sessionId,
      projectPath: session.session?.projectPath,
      projectKey: session.session?.projectKey,
      temporaryWorkspacePath: session.session?.temporaryWorkspacePath,
      content: req.content,
      ...composerReferences(req),
    });
    const messageId = trustedDeliveryId ?? durableUserMessageId(!bridge || releaseMessageId ? candidate : undefined, [
      ...(session.session?.messages ?? []),
      ...(bridge?.queue.list(req.sessionId).flatMap(({ userMessageId }) => userMessageId ? [{ id: userMessageId }] : []) ?? []),
      ...(await persistenceOutbox.hasPendingMessage(req.sessionId, candidate) ? [{ id: candidate }] : []),
    ]);
    if (bridge && messageId !== candidate) {
      releaseMessageId?.();
      releaseMessageId = bridge.reserveTranscriptMessageId(req.sessionId, messageId, req.expectedTurnId);
    }
    if (bridge && !releaseMessageId) throw Object.assign(new Error("Could not reserve transcript ID"), { errorCode: ErrorCodes.CONFLICT });
    const message: UiMessage = {
      id: messageId,
      ...(skill ? { command: skill.command, skillMentions: skill.skillMentions } : {}),
      role: "user",
      // 接收与回执重放使用相同的任务归属。
      taskId: req.expectedTurnId,
      content: steerContent,
      ...(mcpExpansion ? { command: mcpExpansion.command } : {}),
      status: "complete",
      createdAt: new Date().toISOString(),
      steering: true,
      ...(prepared.length || sessionReferences.length
        ? { attachments: [...prepared.map((attachment) => attachment.message), ...sessionReferences] }
        : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
    };
    // Revalidate inside the runtime after all file/host IO. A stale target must
    // never turn into a normal prompt or alter the next turn's configuration.
    if (!isTurnDispatchable(req.sessionId, req.expectedTurnId)) {
      throw Object.assign(new Error("The target turn has ended"), {
        errorCode: ErrorCodes.TURN_NOT_FOUND,
      });
    }
    dispatched = true;
    const result = await sidecar.call<{ accepted: boolean; turnId: string }>("agent.steer", {
      sessionId: req.sessionId, expectedTurnId: req.expectedTurnId, message,
      content: withReferenceStatus(appendPromptFallbackPaths(steerContent, prepared), req, sessionReferences),
      ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
      attachments: [
        ...runtimeAttachments(prepared),
        ...sessionReferences.map((attachment) => ({
          path: attachment.ref, name: attachment.name, kind: attachment.kind, text: attachment.text,
        })),
      ],
    });
    if (!result.accepted) releaseMessageId?.();
    else expertServices?.instances.cancelChecks(req.sessionId);
    return result;
    } catch (error) {
      const failure = error as { errorCode?: string; data?: { errorCode?: string } } | null;
      const code = failure?.errorCode ?? failure?.data?.errorCode;
      if (!dispatched || code === ErrorCodes.TURN_NOT_FOUND || code === ErrorCodes.AGENT_BUSY || code === ErrorCodes.EXPERT_CONFIRMATION_PENDING) {
        releaseMessageId?.();
      } else {
        throw Object.assign(error instanceof Error ? error : new Error(String(error)), { [STEERING_OUTCOME_UNKNOWN]: true });
      }
      throw error;
    }
  });

  async function queueGoal(request: AgentQueuePushRequest) {
    const bridge = agentHostBridge;
    if (!bridge) throw new Error("agent host unavailable");
    await modeRuns.definitionForPrompt("goal");
    return bridge.queue.push(request, async () => {
      await modeRuns.replaceGoal(request.sessionId);
      await modeRuns.resetGoalInput(request.sessionId);
    });
  }

  handle(IPC.invoke.agentPrompt, async (req: AgentPromptRequest & { [PROMOTED_PROMPT]?: boolean }, submittedAt?: number, expectedPermissionMode?: string) => {
    const modeOrigin = modeContinuationOrigin(req);
    const delivery = pluginDelivery(req);
    const background = backgroundContinuationOrigin(req);
    const hostStarted = Boolean(modeOrigin || delivery || background);
    const trustedMessageId = (req as AgentPromptRequest & { [TRUSTED_AGENT_HOST_MESSAGE_ID]?: string })[TRUSTED_AGENT_HOST_MESSAGE_ID];
    const agentHostMessageId = trustedMessageId === req.messageId ? trustedMessageId : undefined;
    const startGoal = goalStartRequested(req);
    const sessionMessageId = sessionMessageIdForPrompt(req);
    const permissionCeiling = req.permissionMode;
    if (permissionCeiling !== undefined && !isPermissionCeiling(permissionCeiling)) {
      throw Object.assign(new Error("Invalid per-turn permission ceiling"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    if (!sidecar) throw new Error("sidecar unavailable");
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    if (req.sessionId.startsWith("native-pi:")) {
      if (startGoal || req.startPlan) rejectNativeAgentOperation(req.sessionId);
      if (permissionCeiling) {
        throw Object.assign(new Error("Native Pi sessions cannot enforce a per-turn permission ceiling"), {
          errorCode: PERMISSION_CEILING_UNAVAILABLE,
        });
      }
      // Desktop-managed MCP servers are not installed in native Pi sessions.
      if (!sessionMessageId && /^\/mcp:\S/.test(req.content)) expandMcpInvocation(req.content, []);
      if (voiceOrigin) {
        throw Object.assign(new Error("Live Voice work is unsupported for native Pi sessions"), {
          errorCode: "NATIVE_PI_UNSUPPORTED",
        });
      }
      if (sessionMessageId || req.truncateFromMessageId || req.truncateBefore !== undefined || req.attachments?.length) {
        throw Object.assign(new Error("Native Pi continuation currently supports text prompts only"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      setNotificationViewingSessionId(req.sessionId);
      return sidecar.call("agent.prompt", {
        sessionId: req.sessionId,
        content: req.content,
        userMessageId: req.messageId,
      });
    }
    if (!host) throw new Error("host unavailable");
    if (background && background.host !== host) throw new Error("Background continuation belongs to an expired Host");
    if (startGoal && activeTurns.has(req.sessionId)) {
      // 不能以桌面身份重新入队而丢失权限上限。
      if (permissionCeiling || expectedPermissionMode !== undefined || connectorQueueForRequest(req)) {
        throw Object.assign(new Error("Session is busy"), { errorCode: ErrorCodes.AGENT_BUSY });
      }
      const entry = await queueGoal({ ...req, userMessageId: req.messageId });
      return { accepted: true, turnId: entry.id };
    }
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    if (background?.kind === "subagent") assertReportCurrent(background, sidecar, req.sessionId);
    agentHostBridge?.requests?.assertAdmission(req.sessionId, background);
    // The mark is added while the compaction still holds the operation and
    // cleared only when the sidecar call settles, so a prompt that acquires
    // the operation after a compaction started always sees it here — checking
    // before the acquire would race the compaction's own setup window.
    if (compactingSessions.has(req.sessionId)) {
      throw Object.assign(new Error("Session is compacting"), {
        errorCode: ErrorCodes.AGENT_BUSY,
      });
    }
    // Install the renderer's prompt-time snapshot before any asynchronous
    // setup. This closes the gap where a fast completion could beat the
    // effect that reports the active chat session. Missing or mismatched
    // context is deliberately fail-safe.
    const requestedViewingSessionId =
      typeof req.viewingSessionId === "string" ? req.viewingSessionId.trim() : "";
    if (!hostStarted && !connectorQueueForRequest(req) && !isConnectorRequest(req) && !isAutomationRequest(req)) {
      setNotificationViewingSessionId(
        requestedViewingSessionId && requestedViewingSessionId === req.sessionId
          ? requestedViewingSessionId
          : null,
      );
    }
    if (modeOrigin && !(await modeRuns.canContinue(req.sessionId))) {
      // The run was paused, stopped or claimed meanwhile: open no durable turn.
      throw Object.assign(new Error("mode run cannot continue"), { errorCode: "MODE_CONTINUATION_SKIPPED" });
    }
    const settings = await host.call<any>("settings.get");
    const sessionResult = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
      messageLimit: 1, contentLimit: 1,
    });
    let session = sessionResult.session;
    if (!session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    if (startGoal && session.task && session.task.kind !== "none") {
      throw Object.assign(new Error("Session task slot is occupied"), { errorCode: ErrorCodes.TASK_SLOT_OCCUPIED });
    }
    if (!hostStarted) {
      continuationCircuitBreaker?.recordUserPrompt(req.sessionId);
    }
    if (background) {
      if (background.kind === "subagent") {
        if (!isAgentLikeMode(session.mode)) {
          throw Object.assign(new Error("Subagent continuation is no longer allowed"), { errorCode: "PERMISSION_DENIED" });
        }
      } else if (session.mode !== "agent" || settings.backgroundJobContinuationEnabled === false || session.remoteWorkspace) {
        throw Object.assign(new Error("Background continuation is no longer allowed"), { errorCode: "PERMISSION_DENIED" });
      }
    }
    // Validate explicit MCP selection before a turn or history replacement.
    // 使用会话的实际工作目录，与临时会话的命令目录保持一致。
    const mcpExpansion = !delivery && !sessionMessageId && /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(
            session.remoteWorkspace ? null : session.projectPath?.trim() || session.temporaryWorkspacePath?.trim() || null,
            { remote: Boolean(session.remoteWorkspace) },
          ),
          Boolean(req.attachments?.length),
        )
      : null;

    const truncateFromMessageId =
      typeof req.truncateFromMessageId === "string"
        ? req.truncateFromMessageId.trim()
        : "";
    const truncateBefore =
      typeof req.truncateBefore === "number" &&
      Number.isFinite(req.truncateBefore) &&
      req.truncateBefore >= 0
        ? Math.floor(req.truncateBefore)
        : undefined;
    let revisionMeta: { rootUserId: string; revisionCount: number; activeRevision: number } | undefined;
    if (truncateFromMessageId || truncateBefore !== undefined) {
      cancelSessionTools(req.sessionId, "Session turn was replaced");
      subagentContinuations?.cancel(req.sessionId);
      // Fail closed: never truncate while background work may still append.
      await stopBackgroundWorkOrThrow({ sidecar, host, sessionId: req.sessionId, onFailure: (reason) => logger.app("session", "warn", "background work stop before transcript rewrite failed", { sessionId: req.sessionId, data: String(reason) }) });
      agentHostBridge?.requests?.cancel(req.sessionId);
      subagentContinuations?.cancel(req.sessionId);
      // Host-owned cut: the kept prefix never crosses the JSON-RPC pipe
      // (issue #211). Abort any leftover running turn first so beginTurn
      // cannot see AGENT_BUSY after a timed-out retry.
      //
      // Capture the target turn and lock the abort reason before the cancel
      // request, as the plain abort path does: a terminal event arriving while
      // the request is in flight must not restate this abort as a completion.
      const regenerateTurnId = activeTurns.get(req.sessionId);
      lockAbortReason(req.sessionId, regenerateTurnId);
      if (sidecar) {
        await sidecar
          .call("agent.abort", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      if (regenerateTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: regenerateTurnId,
        });
      }

      try {
        const currentHost = host;
        const truncated = await persistenceOutbox.prepareSessionReplacement(req.sessionId, () => currentHost, () =>
          currentHost.call<{
            revision?: {
              rootUserId?: string;
              revisionCount?: number;
              activeRevision?: number;
            } | null;
          }>("session.truncateFrom", {
            sessionId: req.sessionId,
            ...(truncateFromMessageId ? { fromMessageId: truncateFromMessageId } : {}),
            ...(truncateBefore !== undefined ? { truncateBefore } : {}),
          }));
        agentHostBridge?.requests?.forget(req.sessionId);
        const revision = truncated.revision;
        if (
          revision?.rootUserId &&
          typeof revision.revisionCount === "number" &&
          typeof revision.activeRevision === "number"
        ) {
          revisionMeta = {
            rootUserId: revision.rootUserId,
            revisionCount: revision.revisionCount,
            activeRevision: revision.activeRevision,
          };
        }
      } catch (error) {
        logger.app("persistence", "warn", "truncate regenerate transcript failed", {
          sessionId: req.sessionId,
          data: String(error),
        });
        throw error;
      }
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(req.sessionId);
        sidecar.clearVendorAuthBindings(req.sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      const refreshed = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId,
        messageLimit: 1, contentLimit: 1,
      });
      session = refreshed.session ?? session;
    }

    if (sessionConfiguration?.hasPending(req.sessionId)) {
      await sessionConfiguration.flush(req.sessionId, true);
      const refreshed = await host.call<{ session?: any }>("session.get", { id: req.sessionId, messageLimit: 1, contentLimit: 1 });
      session = refreshed.session ?? session;
    }
    // Agent Host checked this ceiling before admission. Recheck under the
    // session operation lock so a concurrent configuration cannot widen it.
    const permissionSettings = expectedPermissionMode !== undefined
      ? await host.call<{ defaultPermissionMode?: string }>("settings.get") : settings;
    const permissionMode = session.permissionMode && session.permissionMode !== "inherit"
      ? session.permissionMode : permissionSettings.defaultPermissionMode;
    const effectivePermissionMode: GlobalPermissionMode = permissionMode === "auto" || permissionMode === "accept-edits"
      ? permissionMode : "ask";
    if (expectedPermissionMode !== undefined && expectedPermissionMode !== effectivePermissionMode) {
      throw Object.assign(new Error("Session permissions changed. Confirm the settings and resubmit the message."), { errorCode: "FORBIDDEN" });
    }
    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      session,
      settings,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);

    // beginTurn atomically claims the stable queue key and freezes its surviving receipts.
    if (delivery && (activeTurns.has(req.sessionId) || !delivery.claim(session, effectivePermissionMode))) {
      throw Object.assign(new Error("后台回报已失效或会话忙碌"), { errorCode: ErrorCodes.AGENT_BUSY });
    }
    const queueItemId = connectorQueueForRequest(req);
    const continuationRequestId = agentHostBridge?.requests?.continuationRoot(req.sessionId, background);
    const turn = await host.call<TurnClaim>("session.beginTurn", {
      sessionId: req.sessionId,
      ...(continuationRequestId ? { continuationRequestId } : {}),
      providerId: launch.providerId,
      modelId: launch.modelId,
      ...(sessionMessageId ? { sessionMessageId } : {}),
      ...(queueItemId ? { queueItemId } : {}),
      ...turnCeilingParams(permissionCeiling),
    });
    const durableTurnId = String(turn?.turnId ?? "").trim();
    if (!durableTurnId) {
      throw new Error("session.beginTurn returned no turn");
    }
    if (queueItemId) associateConnectorQueueRun(req.sessionId, durableTurnId, queueItemId);
    activeTurns.set(req.sessionId, durableTurnId);
    const requestId = agentHostBridge?.requests?.bind(req.sessionId, durableTurnId, background, continuationRequestId);
    if (delivery) pluginTasks?.accept(durableTurnId, delivery.receipt);
    expertServices?.instances.markTurnStarted(req.sessionId, durableTurnId);
    activeTurnUsages.delete(req.sessionId);
    let sessionMessage: TurnClaim["sessionMessage"];
    try {
      // Only the admitted turn replaces the Skill sources a running turn reads.
      // Publish before observers hear of the turn: it registers the session's
      // project, which session-scoped plugin events require.
      launch.publishSkillSources?.(durableTurnId);
      recordTurnStart(req.sessionId, durableTurnId);
      assertTurnCeilingRecorded(permissionCeiling, turn, sessionMessageId !== undefined);
      sessionMessage = resolveSessionMessageInput(req.sessionId, sessionMessageId, turn);
    } catch (error) {
      await finishTurn(req.sessionId, "error", (error as { errorCode?: string })?.errorCode, { turnId: durableTurnId });
      throw error;
    }

    // A staged mode claims its run for this durable turn before anything runs;
    // the sidecar then executes the run's own definition snapshot.
    const promptMode = goalPromptMode(launch.sidecarParams.mode ?? "agent", req.startGoal);
    let preparedMode: PreparedModeTurn | undefined;
    let modeDefinition: PreparedModeTurn["definition"] | undefined;
    try {
      preparedMode = await modeRuns.prepareTurn({
        sessionId: req.sessionId,
        turnId: durableTurnId,
        sessionMode: typeof session.mode === "string" ? session.mode : "agent",
        content: sessionMessage?.content ?? req.content,
        origin: modeOrigin ?? "user",
        startGoal: req.startGoal,
        activeGoalTask: session.task?.kind === "goal" && session.task.phase === "running",
      });
      modeDefinition = preparedMode?.definition ?? await modeRuns.definitionForPrompt(promptMode);
    } catch (error) {
      await finishTurn(req.sessionId, modeOrigin ? "aborted" : "error", (error as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw error;
    }

    // Slash expansion (D123, ADR 0024): templates expand before persistence
    // so reseed replays exactly what the model saw; the typed form rides along
    // as `command` for transcript display. Skill aliases are converted into a
    // short model instruction that makes the existing Skill tool call
    // explicit, while the typed form remains the visible transcript chip.
    // `@agent` mentions (ADR 0346) take the same shape with the `Task` tool.
    // Builtin/plugin slash aliases never reach this channel, and unknown
    // /names stay literal text.
    let promptContent = sessionMessage?.content ?? mcpExpansion?.expanded ?? req.content;
    let slashCommand: string | undefined = mcpExpansion?.command;
    let skillMentions: UiMessage["skillMentions"];
    let agentMentions: UiMessage["agentMentions"];
    const hasSlashToken = !sessionMessage && /(^|\s)\/\S/.test(req.content);
    if (!delivery && !sessionMessage && !mcpExpansion && (hasSlashToken || req.content.includes("@"))) {
      try {
        const foundAgents = await resolvePromptAgentMentions({
          content: req.content,
          mode: launch.sidecarParams?.mode,
          subagentNames: launch.sidecarParams?.subagentsEnabled !== false && Array.isArray(launch.sidecarParams?.subagents)
            ? launch.sidecarParams.subagents.map((definition: { name: string }) => definition.name)
            : [],
          workspaceRoot: session.remoteWorkspace
            ? null
            : (launch.workspaceRoot ?? launch.projectPath ?? null),
        });
        if (!hasSlashToken) {
          if (foundAgents.length > 0) {
            promptContent = composeMentionPrompt(req.content, [], foundAgents);
            slashCommand = req.content;
            agentMentions = foundAgents;
          }
        } else {
          const remote = Boolean(session.remoteWorkspace || session.projectPath?.startsWith("remote-project:"));
          const root = remote ? null : await optionalWorkspaceRoot();
          const commands = await composerCommandService.buildComposerCommands(
            session.remoteWorkspace ? null : launch.projectPath ?? session.temporaryWorkspacePath ?? root,
            { remote: Boolean(session.remoteWorkspace), mode: modeDefinition?.id ?? promptMode, sessionId: req.sessionId },
          );
          const mentions = commandMentions(req.content, commands);
          if (mentions && (mentions.length > 0 || foundAgents.length > 0)) {
            promptContent = composeMentionPrompt(req.content, mentions, foundAgents);
            slashCommand = req.content;
            if (mentions.length > 0) skillMentions = mentions;
            if (foundAgents.length > 0) agentMentions = foundAgents;
          } else if (req.content.startsWith("/")) {
            const templates = await loadComposerTemplatesCached(root?.startsWith("remote-project:") ? null : root);
            const expansion = expandSlashInvocation(req.content, templates);
            if (expansion) {
              promptContent = expansion.expanded;
              slashCommand = expansion.command;
            }
          }
        }
      } catch (error) {
        logger.app("session", "warn", "slash expansion failed; sending literal text", {
          sessionId: req.sessionId,
          data: String(error),
        });
      }
    }

    // The binding's image override already shaped this modelConfig, so the
    // transport gate and the settings switch cannot disagree.
    const supportsVision = visionFromModelConfig(
      launch.sidecarParams.provider.modelConfig,
    );
    let preparedAttachments: PreparedPromptAttachment[];
    try {
      preparedAttachments = sessionMessage || delivery ? [] : await preparePromptAttachments(
        dataDir,
        req.sessionId,
        session.remoteWorkspace ? undefined : session.projectPath?.trim() || session.temporaryWorkspacePath?.trim() || undefined,
        req.attachments ?? [],
        supportsVision,
        mediaCapabilitiesForProvider(launch.sidecarParams.provider),
        promptContent,
        Boolean(launch.sidecarParams.audioEnhancement),
        Boolean(launch.sidecarParams.videoEnhancement),
        session.projectKey,
      );
      await enhanceAttachments(sidecar, preparedAttachments, req.sessionId, durableTurnId, req.content,
        launch.sidecarParams.audioEnhancement, launch.sidecarParams.videoEnhancement);
    } catch (error) {
      if (preparedMode?.modeTurn) await modeRuns.abandonTurn(req.sessionId, durableTurnId).catch(() => undefined);
      const errorCode = (error as { errorCode?: string })?.errorCode;
      await finishTurn(req.sessionId, errorCode === "TURN_ABORTED" ? "aborted" : "error", errorCode, {
        turnId: durableTurnId,
      });
      throw error;
    }
    // A `pi-desktop://session/<id>` link in the draft becomes a bounded excerpt
    // that travels with this message from now on (issue #1324). A skipped link
    // stays plain text; nothing else about the prompt changes.
    const sessionReferences = sessionMessage || delivery ? [] : await resolveSessionReferences({
      host,
      logger,
      sessionId: req.sessionId,
      projectKey: session.projectKey,
      projectPath:
        typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
      temporaryWorkspacePath: session.temporaryWorkspacePath,
      content: req.content,
      ...composerReferences(req),
    });
    const modelContent = sessionMessage?.content ?? appendPromptFallbackPaths(promptContent, preparedAttachments);

    let userMessageId = durableUserMessageId(
      req.messageId,
      Array.isArray(session.messages) ? session.messages : [],
    );
    let releaseUserMessageId = !modeOrigin && !background
      ? agentHostBridge?.reserveTranscriptMessageId(
          req.sessionId,
          userMessageId,
          durableTurnId,
          agentHostMessageId && userMessageId === agentHostMessageId ? { reuseAdmission: true } : undefined,
        )
      : undefined;
    if (!modeOrigin && !background && agentHostBridge && !releaseUserMessageId) {
      userMessageId = crypto.randomUUID();
      releaseUserMessageId = agentHostBridge.reserveTranscriptMessageId(req.sessionId, userMessageId, durableTurnId);
      if (!releaseUserMessageId) {
        throw Object.assign(new Error("Could not reserve a transcript message ID"), { errorCode: ErrorCodes.CONFLICT });
      }
    }
    if (agentHostMessageId && userMessageId === agentHostMessageId && !modeOrigin && !background) {
      // An immediate admission holds its own reservation across runtime.prompt.
      // For boundary queue rows no admission remains, so the full transcript
      // and pending outbox must confirm the one-message window above.
      let present: { contains?: boolean } | undefined;
      let pending = false;
      try {
        [present, pending] = await Promise.all([
          host.call<{ contains?: boolean }>("session.containsMessage", {
            id: req.sessionId, messageId: userMessageId,
          }),
          persistenceOutbox.hasPendingMessage?.(req.sessionId, userMessageId) ?? false,
        ]);
      } catch (error) {
        releaseUserMessageId?.();
        throw error;
      }
      if (present?.contains || pending) {
        releaseUserMessageId?.();
        userMessageId = crypto.randomUUID();
        releaseUserMessageId = agentHostBridge?.reserveTranscriptMessageId(
          req.sessionId, userMessageId, durableTurnId,
        );
        if (agentHostBridge && !releaseUserMessageId) {
          throw Object.assign(new Error("Could not reserve a transcript message ID"), { errorCode: ErrorCodes.CONFLICT });
        }
      }
    }

    // The renderer already shows this row under its own id (D288); persisting
    // and echoing under the same id lets the echo replace it in place.
    const userMessage = {
      id: userMessageId,
      ...(revisionMeta ? {
        revisionRootId: revisionMeta.rootUserId,
        revisionCount: revisionMeta.revisionCount,
        activeRevision: revisionMeta.activeRevision,
      } : {}),
      role: "user" as const,
      taskId: durableTurnId,
      turnId: durableTurnId,
      content: promptContent,
      ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
      createdAt: new Date(submittedAt ?? Date.now()).toISOString(),
      status: "complete" as const,
      ...(preparedAttachments.length || sessionReferences.length
        ? {
            attachments: [
              ...preparedAttachments.map((attachment) => attachment.message),
              ...sessionReferences,
            ],
          }
        : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
      ...(slashCommand ? { command: slashCommand } : {}),
      ...(skillMentions ? { skillMentions } : {}),
      ...(agentMentions ? { agentMentions } : {}),
    };
    // 宿主续行不属于用户输入，不写入用户消息。
    let insertedUserMessageId: string | null | undefined;
    if (!hostStarted) try {
      const persisted = await host.call<{ insertedUserMessageId?: string | null }>("session.appendMessage", {
        sessionId: req.sessionId,
        message: userMessage,
        turnId: durableTurnId,
      });
      insertedUserMessageId = persisted?.insertedUserMessageId;
    } catch (error) {
      releaseUserMessageId?.();
      if (preparedMode?.modeTurn) await modeRuns.abandonTurn(req.sessionId, durableTurnId).catch(() => undefined);
      await finishTurn(
        req.sessionId,
        "error",
        (error as { data?: { errorCode?: string }; errorCode?: string })?.data
          ?.errorCode ??
          (error as { errorCode?: string })?.errorCode,
        { turnId: durableTurnId },
      );
      // A turn whose user message could not be appended must not be started:
      // restarting it here would run a prompt the transcript does not contain.
      throw error;
    }
    if (insertedUserMessageId && !sessionMessage && !truncateFromMessageId && truncateBefore === undefined &&
        !scheduledRunsBySession?.has(req.sessionId) && !isAutomationRequest(req)) {
      try {
        observePersistedUserMessage?.({ sessionId: req.sessionId, turnId: durableTurnId, messageId: insertedUserMessageId }, req.content);
      } catch (error) {
        logger.app("plugin", "warn", "persisted user message observation failed", {
          sessionId: req.sessionId, data: String(error),
        });
      }
    }
    let pluginTurnReports: import("@pi-desktop/plugin-sdk").PluginTaskReport[] | undefined;
    if (!hostStarted) {
      if (promptMode === "agent" && !permissionCeiling && !sessionMessage && !voiceOrigin &&
          !session.remoteWorkspace && !session.scheduledRun && !scheduledRunsBySession?.has(req.sessionId) &&
          !isAutomationRequest(req) && !isConnectorRequest(req) && !preparedMode?.modeTurn) {
        pluginTurnReports = await pluginTasks?.begin({ sessionId: req.sessionId, turnId: durableTurnId,
          userAt: Date.parse(userMessage.createdAt), project: session.projectPath ?? session.temporaryWorkspacePath ?? "",
          permission: effectivePermissionMode });
      } else pluginTasks?.stop(req.sessionId);
      emitAgentEvent({
        sessionId: req.sessionId,
        turnId: durableTurnId,
        ts: Date.now(),
        event: { type: "message_start", message: userMessage },
      } satisfies AgentEventEnvelope);
      emitAgentEvent({
        sessionId: req.sessionId,
        turnId: durableTurnId,
        ts: Date.now(),
        event: { type: "message_end", message: userMessage },
      } satisfies AgentEventEnvelope);
    }

    let result: { accepted: boolean; turnId: string };
    const isTrustedCompletionNotice =
      sessionMessage?.origin.kind === "completion" &&
      sessionMessage.origin.targetSessionId === req.sessionId &&
      Boolean(
        sessionMessage.origin.messageId.trim() &&
        sessionMessage.origin.replyToMessageId?.trim(),
      );
    // Only the Host claim can enable a silent completion reply on this turn.
    if (isTrustedCompletionNotice) completionNoticeTurns.add(durableTurnId);
    try {
      let completion: UiMessage | undefined;
      if (background) {
        if (background.kind === "subagent") {
          completion = await persistTaskReport(background, req.sessionId, durableTurnId, host, sidecar,
            () => getHost() === host && getSidecar() === sidecar && isTurnDispatchable(req.sessionId, durableTurnId), emitAgentEvent, requestId);
        } else {
          if (getHost() !== host || getSidecar() !== sidecar || launch.sidecarParams.remoteWorkspace || !isTurnDispatchable(req.sessionId, durableTurnId)) {
            throw new Error("Background continuation admission expired");
          }
          const batchIds = background.ids && background.ids.length > 0 ? background.ids : [background.id];
          let snapshots: unknown[];
          if (batchIds.length > 1) {
            const batch = await host.call<{ jobs: unknown[] }>("backgroundContinuations.claimBatch", {
              sessionId: req.sessionId,
              ids: batchIds,
              turnId: durableTurnId,
            });
            snapshots = batch.jobs;
          } else {
            const snapshot = await host.call("backgroundContinuations.claim", {
              sessionId: req.sessionId,
              id: batchIds[0],
              turnId: durableTurnId,
            });
            snapshots = [snapshot];
          }
          const claimedIds = snapshots
            .map((entry) => (entry as { job?: { id?: unknown } } | null)?.job?.id)
            .filter((id): id is string => typeof id === "string" && id.length > 0);
          completion = backgroundBatchCompletionMessage(
            claimedIds.length > 0 ? claimedIds : batchIds,
            durableTurnId,
            snapshots,
            background.sourceTurnId,
            requestId,
            background.consecutiveIdenticalFailures,
          );
          await host.call("session.appendMessage", { sessionId: req.sessionId, message: completion, turnId: durableTurnId });
          emitAgentEvent({ sessionId: req.sessionId, turnId: durableTurnId, ts: Date.now(), event: { type: "message_end", message: completion } });
          if (getHost() !== host || getSidecar() !== sidecar || !isTurnDispatchable(req.sessionId, durableTurnId)) {
            throw new Error("Background continuation dispatch expired");
          }
        }
      }
      result = await sidecar.call<{ accepted: boolean; turnId: string }>(
        "agent.prompt",
        {
          ...launch.sidecarParams,
          ...(modeDefinition ? { modeDefinition: toSidecarModeDefinition(modeDefinition) } : {}),
          mode: preparedMode?.modeTurn ? preparedMode.definition.id : promptMode,
          ...(req[PROMOTED_PROMPT] ? { immediateSend: true } : {}),
          baseMode: launch.sidecarParams.baseMode ?? (launch.sidecarParams.mode === "ptc" ? "ptc" : "agent"),
          ...(preparedMode?.modeTurn ? { modeTurn: preparedMode.modeTurn } : {}),
          // The host-created durable turn is the approval identity used by
          // Rust. The runtime must not replace it with a provider-local UUID.
          turnId: durableTurnId,
          cacheWarmingEligible: (!background || background.kind === "subagent") &&
            !delivery && !sessionMessage && !voiceOrigin && !launch.sidecarParams.remoteWorkspace &&
            !scheduledRunsBySession?.has(req.sessionId) && !isAutomationRequest(req),
          content: background ? "" : sessionMessage ? modelContent : withReferenceStatus(modelContent, req, sessionReferences),
          ...(completion ? { backgroundCompletion: completion } : {}),
          ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
          ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
          attachments: [
            ...runtimeAttachments(preparedAttachments),
            ...sessionReferences.map((attachment) => ({
              path: attachment.ref,
              name: attachment.name,
              kind: attachment.kind,
              text: attachment.text,
            })),
          ],
          ...(hostStarted ? {} : { userMessageId: userMessage.id }),
          ...(delivery ? { pluginTaskReport: { images: delivery.report.images, audio: delivery.report.audio } } : {}),
          ...(pluginTurnReports?.length ? { pluginTurnReports } : {}),
        },
      );
      if (background?.kind === "subagent") recordPromptReceipt(background, durableTurnId, result);
    } catch (e) {
      if (background && background.kind !== "subagent") {
        const batchIds = background.ids && background.ids.length > 0 ? background.ids : [background.id];
        for (const id of batchIds) {
          await host.call("backgroundContinuations.fail", { sessionId: req.sessionId, id }).catch((error: unknown) => logger.app("session", "warn", "Background continuation failure could not be recorded", { data: String(error) }));
        }
      }
      completionNoticeTurns.delete(durableTurnId);
      if (preparedMode?.modeTurn) await modeRuns.abandonTurn(req.sessionId, durableTurnId).catch(() => undefined);
      await finishTurn(req.sessionId, "error", (e as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw e;
    }
    logger.app("session", "info", "prompt accepted", {
      sessionId: req.sessionId,
      turnId: result.turnId,
      data: { providerId: launch.providerId, modelId: launch.modelId },
    });
    return isConnectorRequest(req) ? { ...result, turnId: durableTurnId } : result;
    } finally {
      releaseSessionOperation();
    }
  });

  handle(IPC.invoke.sessionCompactionModelGet, async (req: { sessionId: string }) => {
    if (typeof req?.sessionId !== "string" || !req.sessionId.trim()) {
      throw Object.assign(new Error("sessionId is required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    return getSessionCompactionModel(dataDir, req.sessionId);
  });

  handle(IPC.invoke.sessionCompactionModelSet, async (req: { sessionId: string; model: SessionCompactionModel | null }) => {
    rejectNativeAgentOperation(req?.sessionId ?? "");
    if (!host || typeof req?.sessionId !== "string" || !req.sessionId.trim()) {
      throw Object.assign(new Error("sessionId is required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const detail = await host.call<{ session?: unknown }>("session.get", { id: req.sessionId });
    if (!detail.session) throw Object.assign(new Error("Session not found"), { errorCode: ErrorCodes.NOT_FOUND });
    if (req.model !== null) {
      const model = req.model;
      if (!model || typeof model.providerId !== "string" || typeof model.modelId !== "string" ||
          !model.providerId.trim() || !model.modelId.trim()) {
        throw Object.assign(new Error("Invalid compaction model"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
      }
      const result = await host.call<{ providers: Array<{ id: string; enabled?: boolean; models?: Array<{ id: string }>; defaultModelId?: string }> }>(
        "providers.list", { includeDisabled: false },
      );
      const provider = result.providers.find((row) => row.id === model.providerId && row.enabled !== false);
      if (!provider || !(provider.models?.some((entry) => entry.id === model.modelId) ||
          (!provider.models?.length && provider.defaultModelId === model.modelId))) {
        throw Object.assign(new Error("Compaction model is unavailable"), { errorCode: ErrorCodes.MODEL_NOT_CONFIGURED });
      }
    }
    return setSessionCompactionModel(dataDir, req.sessionId, req.model);
  });

  handle(IPC.invoke.agentCompact, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    // Hold the session operation across admission (busy check, settings,
    // session read, launch resolution) so a prompt submitted during setup
    // queues behind it instead of starting a turn the compaction would run
    // against mid-stream (issue #2289).
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    let ownsCompaction = false;
    let detail: { session?: any };
    let launch: any;
    try {
      if (activeTurns.has(req.sessionId)) {
        throw Object.assign(new Error("Session already has an active turn"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      // A second compact behind a still-pending first one must not reach the
      // sidecar: its failure path would clear the mark the first compaction
      // still holds and un-guard admission (issue #2289 re-review).
      if (compactingSessions.has(req.sessionId)) {
        throw Object.assign(new Error("Session is already compacting"), {
          errorCode: ErrorCodes.AGENT_BUSY,
        });
      }
      const settings = await host.call<any>("settings.get");
      detail = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId, messageLimit: 1, contentLimit: 1,
      });
      if (!detail.session) {
        throw Object.assign(new Error("Session not found"), {
          errorCode: ErrorCodes.NOT_FOUND,
        });
      }
      launch = await resolveAgentRuntimeLaunch(
        req.sessionId,
        detail.session,
        settings,
      );
      sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
      // Mark before releasing: the mark is what admission sees, while the
      // released operation is what keeps Stop live — agentAbort acquires the
      // same operation and must not wait for the summarization to finish.
      compactingSessions.add(req.sessionId);
      ownsCompaction = true;
    } finally {
      releaseSessionOperation();
    }
    // A lost reply is not the sidecar's verdict: the sidecar keeps summarizing
    // and persists the checkpoint through host-core, so the durable record
    // decides whether this manual compaction succeeded (issue #795).
    const startedWith = compactionRecordId(detail.session);
    try {
      let result: unknown;
      try {
        result = await sidecar.call("agent.compact", launch.sidecarParams);
      } catch (error) {
        if (!isRpcTimeoutError(error)) throw error;
        const settled = await host.call<{ session?: unknown }>("session.get", {
          id: req.sessionId, messageLimit: 1, contentLimit: 1,
        });
        const landed = compactionRecordId(settled.session);
        if (landed === startedWith) throw error;
        logger.app("session", "warn", "manual compaction outlived its transport deadline; the checkpoint landed", {
          sessionId: req.sessionId,
          data: { compactionId: landed },
        });
        return { accepted: true };
      }
      logger.app("session", "info", "context compacted manually", {
        sessionId: req.sessionId,
        data: { sessionProviderId: launch.providerId, sessionModelId: launch.modelId },
      });
      return result;
    } finally {
      // Only the call that won compaction ownership may clear the mark: a
      // rejected duplicate must never un-guard the first compaction.
      if (ownsCompaction) {
        compactingSessions.delete(req.sessionId);
        pluginTasks?.drainSession(req.sessionId);
      }
    }
  });

  handle(IPC.invoke.subagentPersistenceGet, async () => subagentSnapshots.getSettings());
  handle(IPC.invoke.subagentPersistenceSet, async (req: { enabled: boolean }) => {
    if (!req || typeof req.enabled !== "boolean") throw new Error("enabled must be a boolean");
    return subagentSnapshots.setEnabled(req.enabled);
  });
  handle(IPC.invoke.subagentPersistenceClear, async () => subagentSnapshots.clearSnapshots());

  handle(IPC.invoke.subagentRecallStatus, async (req: { sessionId: string; delegationId: string }) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      typeof req.delegationId !== "string" || !req.delegationId.trim()) throw new Error("sessionId and delegationId are required");
    if (sidecar) {
      try {
        const live = await sidecar.call<{ status: string }>("agent.subagentRecallStatus", req);
        if (live.status !== "unavailable") return live;
      } catch {
        // 只读查询可回退到主进程目录；磁盘结果仍须通过恢复资格校验。
      }
    }
    return subagentSnapshots.readRecallStatus(req.sessionId, req.delegationId);
  });

  handle(IPC.invoke.subagentGuide, async (req: SubagentGuideRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim()) throw new Error("sessionId is required");
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.subagentGuide", req);
  });

  handle(IPC.invoke.subagentStop, async (req: { sessionId: string; delegationId: string; expectedExecution?: number }) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      typeof req.delegationId !== "string" || !req.delegationId.trim()) throw new Error("sessionId and delegationId are required");
    if (req.expectedExecution !== undefined && (!Number.isSafeInteger(req.expectedExecution) || req.expectedExecution < 1)) throw new Error("expectedExecution must be a positive safe integer");
    let queryFailed = false;
    if (sidecar) {
      let live: { status: string } | undefined;
      try { live = await sidecar.call<{ status: string }>("agent.subagentRecallStatus", req); }
      catch { queryFailed = true; }
      if (live && live.status !== "unavailable") return sidecar.call("agent.subagentStop", req);
    }
    const before = await subagentSnapshots.readRecallStatus(req.sessionId, req.delegationId);
    const cancellation = queryFailed && sidecar
      ? sidecar.call("agent.subagentStop", req).then(() => true, () => false)
      : Promise.resolve(true);
    const receipt = await subagentSnapshots.revokeExecution({ sessionId: req.sessionId,
      delegationId: req.delegationId, expectedExecution: req.expectedExecution,
      source: "user", reason: "用户撤销子代理召回" });
    const localCancellationConfirmed = await cancellation;
    if (!localCancellationConfirmed && before.status === "running") {
      throw new Error("召回已持久撤销，但运行进程未确认取消；当前工具可能仍在收尾。");
    }
    if (host) {
      const settledRes = await host.call<{ settled?: UiMessage[] }>("session.settleDelegations", {
        sessionId: req.sessionId,
        delegationIds: [req.delegationId],
        ...(req.expectedExecution !== undefined
          ? { expectedExecutions: { [req.delegationId]: req.expectedExecution } }
          : {}),
        status: "stopped",
      }).catch(() => null);
      for (const message of settledRes?.settled ?? []) {
        emitAgentEvent?.({
          sessionId: req.sessionId,
          turnId: message.taskId ?? "",
          ts: Date.now(),
          event: { type: "message_end", message },
        });
      }
    }
    return { ok: true, ...receipt, canResume: false, persistenceState: "revoked", localCancellationConfirmed };
  });

  handle(IPC.invoke.agentAbort, async (req: { sessionId: string; turnId?: string; scope?: "turn" | "all" }) => {
    const scope = req.scope === "all" ? "all" : "turn";
    if (scope === "all") {
      getAgentHostBridge()?.requests?.cancel(req.sessionId);
      subagentContinuations?.cancel(req.sessionId);
    }
    if (sidecar) cancelMedia(sidecar, req.sessionId, scope === "all" ? undefined : req.turnId);
    // Prompt admission holds this same session operation until the sidecar has
    // accepted the turn. Waiting here closes the startup window where the
    // renderer already shows Stop but activeTurns/runtime are not ready yet.
    // Without the wait, agent.abort can return successfully while finding no
    // runtime, and the prompt then starts after the user's first click.
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const abortedTurnId = activeTurns.get(req.sessionId);
    if (scope !== "all" && req.turnId && abortedTurnId !== req.turnId) return { ok: false, aborted: false };
    if (scope === "turn" && !abortedTurnId && getAgentHostBridge()?.requests?.stopWaiting(req.sessionId)) {
      logger.app("session", "info", "request wait stopped", { sessionId: req.sessionId });
      return { ok: true, stoppedWaiting: true };
    }
    if (!sidecar && scope !== "all") throw new Error("sidecar unavailable");
    if (scope === "all") pluginTasks?.stop(req.sessionId);
    logger.app("session", "info", scope === "all" ? "prompt and background work aborted" : "prompt aborted", { sessionId: req.sessionId });
    if (abortedTurnId) {
      agentHostBridge?.markAborting(req.sessionId);
      // Lock the abort reason before the first await: the cancel RPC can take a
      // while, and a terminal event arriving in that window must not settle the
      // turn as completed.
      lockAbortReason(req.sessionId, abortedTurnId);
    }
    const executionId =
      approvedExecutionIdsBySession.get(req.sessionId) ??
      [...claimedExecutionSessions].find(
        ([, sessionId]) => sessionId === req.sessionId,
      )?.[0];
    let result: unknown = { ok: true };
    let abortError: unknown;
    try {
      agentExtensions.cancelPrompts(req.sessionId);
      cancelSessionTools(req.sessionId, "Session turn was aborted");
      expertServices?.instances.cancelInFlight(req.sessionId);
      await expertServices?.confirmations.cancelForSession(req.sessionId).catch(() => undefined);
      if (sidecar) {
        try {
          result = await sidecar.call("agent.abort", {
            ...req,
            scope,
            ...(abortedTurnId ? { turnId: abortedTurnId } : {}),
          });
        } catch (error) {
          if (scope !== "all") throw error;
          abortError = error;
        }
      }
      if (scope === "all") {
        getAgentHostBridge()?.requests?.cancel(req.sessionId);
        if (!host) throw new Error("Background task host unavailable");
        const stopped = await host.call<{ ok?: boolean }>("backgroundTasks.stopSession", { sessionId: req.sessionId, suppressDelivery: true });
        if (stopped?.ok === false) throw new Error("Background task stop rejected");
      }
      if (abortError) throw abortError;
    } finally {
      if (abortedTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: abortedTurnId,
        });
      }
      if (scope === "all") {
        subagentContinuations?.cancel(req.sessionId);
        onBackgroundWorkDrained?.(req.sessionId);
      }
      if (executionId) {
        await finishApprovedExecution(
          executionId,
          "interrupted",
          "PLAN_EXECUTION_INTERRUPTED",
        );
      }
    }
    if (scope === "all") getAgentHostBridge()?.requests?.stopWaiting(req.sessionId, scope);
    return scope === "turn" && getAgentHostBridge()?.requests?.waiting(req.sessionId)
      ? { ...(typeof result === "object" ? result : {}), requestPending: true } : result;
    } finally {
      releaseSessionOperation?.();
    }
  });

  handle(IPC.invoke.subagentsList, async (req: { sessionId?: string; activeSessionIdsOnly?: boolean } | string) => {
    if (typeof req !== "string" && req?.activeSessionIdsOnly === true) {
      return sidecar ? sidecar.call("agent.listSubagents", { activeSessionIdsOnly: true }) : { sessionIds: [] };
    }
    const sessionId = typeof req === "string" ? req : String(req?.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId required");
    if (!sessionId.startsWith("native-pi:") && subagentContinuations) return subagentContinuations.list(sessionId, sidecar);
    if (sessionId.startsWith("native-pi:") || !sidecar) return { subagents: [], pendingDeliveryCount: 0 };
    return sidecar.call("agent.listSubagents", { sessionId });
  });

  handle(IPC.invoke.agentStopSubagents, async (req: AgentStopSubagentsRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      (req.delegationIds !== undefined && (!Array.isArray(req.delegationIds) ||
        req.delegationIds.length === 0 || req.delegationIds.length > 100 ||
        req.delegationIds.some(id => typeof id !== "string" || !id.trim())))) {
      throw new Error("Invalid subagent stop request");
    }
    if (req.expectedExecutions !== undefined && (
      !req.expectedExecutions || typeof req.expectedExecutions !== "object" || Array.isArray(req.expectedExecutions) ||
      Object.entries(req.expectedExecutions).some(([id, execution]) =>
        !req.delegationIds?.includes(id) || !Number.isSafeInteger(execution) || execution < 1)
    )) throw new Error("Invalid subagent execution selection");
    rejectNativeAgentOperation(req.sessionId);
    const liveResult = sidecar
      ? await sidecar.call<{ pending: string[]; handled: string[] }>("agent.stopSubagents", req)
      : { pending: [], handled: [] };
    const { pending } = liveResult;
    const handled = new Set(liveResult.handled);
    const staleIds = req.delegationIds
      ? req.delegationIds.filter((id) => !handled.has(id))
      : undefined;
    const shouldSettleStale = req.delegationIds
      ? (staleIds?.length ?? 0) > 0
      : handled.size === 0;
    if (shouldSettleStale && host) {
      const staleExpected = staleIds && req.expectedExecutions
        ? Object.fromEntries(
            Object.entries(req.expectedExecutions).filter(([id]) => staleIds.includes(id)),
          )
        : undefined;
      const settledRes = await host.call<{ settled?: UiMessage[] }>("session.settleDelegations", {
        sessionId: req.sessionId,
        ...(staleIds ? { delegationIds: staleIds } : {}),
        ...(staleExpected && Object.keys(staleExpected).length > 0
          ? { expectedExecutions: staleExpected }
          : {}),
        status: "stopped",
      });
      for (const message of settledRes?.settled ?? []) {
        emitAgentEvent?.({
          sessionId: req.sessionId,
          turnId: message.taskId ?? "",
          ts: Date.now(),
          event: { type: "message_end", message },
        });
        const details = message.toolResult && typeof message.toolResult === "object"
          ? (message.toolResult as { details?: { delegationId?: unknown; execution?: unknown } }).details
          : undefined;
        if (typeof details?.delegationId === "string" && details.delegationId) {
          const execution = typeof details.execution === "number" && Number.isSafeInteger(details.execution) && details.execution > 0
            ? details.execution
            : undefined;
          await subagentSnapshots?.revokeExecution({
            sessionId: req.sessionId,
            delegationId: details.delegationId,
            ...(execution !== undefined ? { expectedExecution: execution } : {}),
            source: "user",
            reason: "Subagent stopped by user",
          }).catch(() => undefined);
        }
      }
    } else if (!sidecar && !host) {
      throw new Error("sidecar unavailable");
    }
    return { pending };
  });

  handle(IPC.invoke.agentStop, async (req: AgentStopRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    cancelMedia(sidecar, req.sessionId, req.turnId);
    const release = await acquireSessionOperation(req.sessionId);
    try {
      const activeTurnId = activeTurns.get(req.sessionId);
      if (req.turnId && activeTurnId !== req.turnId) return { requested: false };
      pluginTasks?.stop(req.sessionId);
      logger.app("session", "info", "prompt graceful stop requested", {
        sessionId: req.sessionId,
        ...(req.turnId ? { turnId: req.turnId } : {}),
      });
      return await sidecar.call("agent.stop", req);
    } finally {
      release();
    }
  });

  handle(IPC.invoke.agentGetStatus, async (sessionId: string) => {
    for (const job of pendingMedia.values()) {
      if (job.sessionId === sessionId && job.status) return { scratchBusy: true, status: job.status };
    }
    // 主回合结束后由主进程跟踪后台工作，不能把 sidecar 的空闲当成整条请求结束。
    const waitingStatus = () => {
      const requestWait = !activeTurns.has(sessionId) && getAgentHostBridge()?.requests?.detail(sessionId);
      return requestWait ? { status: { sessionId, isRunning: true, pendingToolConfirmations: 0 }, requestWait } : undefined;
    };
    const waiting = waitingStatus();
    if (waiting) return waiting;
    if (!sidecar) throw new Error("sidecar unavailable");
    const result = await sidecar.call<{ status?: { isRunning?: boolean; currentTurnId?: string } }>("agent.getStatus", { sessionId });
    const turnId = activeTurns.get(sessionId);
    if (!turnId) return waitingStatus() ?? result;
    if (result?.status && !result.status.isRunning) {
      return { ...result, status: { ...result.status, isRunning: true, currentTurnId: result.status.currentTurnId ?? turnId } };
    }
    return result;
  });

  // The Host-owned turn queue (D375 / D386). The renderer mirrors it; the
  // headless module admits, orders, and drains it.
  handle(IPC.invoke.agentQueuePush, async (req: AgentQueuePushRequest) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    const sessionMessageId = sessionMessageIdForPrompt(req);
    if (goalStartRequested(req)) return queueGoal(req);
    return agentHostBridge.queue.push(sessionMessageId ? { ...req, sessionMessageId } : req);
  });
  handle(IPC.invoke.agentQueueList, async (req: { sessionId: string; attach?: boolean }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    if (req.attach) {
      try {
        await agentHostBridge.attach(req.sessionId);
      } catch (error) {
        if (!(error instanceof Error && "errorCode" in error && error.errorCode === "AGENT_UNAVAILABLE")) {
          throw error;
        }
        logger.app("runtime", "warn", "local turn queue attach paused", {
          data: { sessionId: req.sessionId, error: String(error) },
        });
      }
    }
    return { entries: agentHostBridge.queue.list(req.sessionId) };
  });
  handle(IPC.invoke.agentQueueRemove, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.remove(req.turnId);
    return { ok: true };
  });
  handle(IPC.invoke.agentQueuePrioritize, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.prioritize(req.turnId);
    return { ok: true };
  });
  // "Send now" while the session runs: the named queue entry is delivered into
  // the turn that is already live instead of stopping it.
  handle(IPC.invoke.agentQueueSteer, async (req: AgentQueueSteerRequest) => {
    if (!req?.sessionId || !req.queuedTurnId || !req.expectedTurnId) {
      throw Object.assign(new Error("Queue entry and target turn required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    return agentHostBridge.queue.steer(req);
  });

  handle(
    IPC.invoke.agentQueueReorder,
    async (req: { turnId: string; direction: "up" | "down" }) => {
      if (!agentHostBridge) throw new Error("agent host unavailable");
      if (req.direction !== "up" && req.direction !== "down") {
        throw new Error(`unknown queue reorder direction: ${String(req.direction)}`);
      }
      return agentHostBridge.queue.reorder(req.turnId, req.direction);
    },
  );

  handle(IPC.invoke.toolResolvePermission, async (resolution: {
    requestId: string;
    decision: string;
  }) => {
    if (!host) throw new Error("host unavailable");
    logger.app("permission", "info", "permission resolved", {
      data: { requestId: resolution.requestId, decision: resolution.decision },
    });
    const resolved = await host.call("permissions.resolve", resolution);
    agentHostBridge?.settleApproval(resolution.requestId, {
      ...(resolution.decision === "allow-once" ||
      resolution.decision === "allow-session" ||
      resolution.decision === "deny"
        ? { decision: resolution.decision }
        : {}),
    });
    return resolved;
  });

  handle(IPC.invoke.askToolResolve, async (resolution: AskToolResolution) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const sessionId = String(resolution?.sessionId ?? "").trim();
    const requestId = String(resolution?.requestId ?? "").trim();
    if (!sessionId || !requestId) throw new Error("asktool resolution identity required");
    const runtime = sidecar;
    const bridge = agentHostBridge;
    const key = JSON.stringify([sessionId, requestId]);
    const answers = JSON.stringify(resolution.answers);
    const active = askResolutions.get(key);
    if (active?.sidecar === runtime) {
      if (active.answers !== answers) {
        throw Object.assign(new Error("another answer is already being submitted for this question"), {
          errorCode: ErrorCodes.CONFLICT,
        });
      }
      return active.promise;
    }
    // This IPC is also the Host input port's runtime adapter. Re-entering
    // AgentHost.respondInput here recurses back into this same handler.
    const promise = (async () => {
      const result = await runtime.call<{ ok: boolean }>("asktool.resolve", {
        ...resolution,
        sessionId,
        requestId,
      });
      if (result?.ok !== true) throw new Error("asktool answer was not acknowledged");
      bridge?.notifyInputResolved({ sessionId, inputId: requestId });
      return result;
    })();
    const pending = { sidecar: runtime, answers, promise };
    askResolutions.set(key, pending);
    try {
      return await promise;
    } finally {
      if (askResolutions.get(key) === pending) askResolutions.delete(key);
    }
  });

  handle(IPC.invoke.plansPending, async (input: { sessionId?: string } = {}) => {
    if (!host) throw new Error("host unavailable");
    return host.call("plans.pending", {
      ...(typeof input.sessionId === "string" && input.sessionId.trim()
        ? { sessionId: input.sessionId.trim() }
        : {}),
    });
  });

  handle(IPC.invoke.plansResolve, async (resolution: PlanResolveRequest) => {
    if (!host) throw new Error("host unavailable");
    const proposalId = String(resolution?.proposalId ?? "").trim();
    if (!proposalId) throw new Error("proposalId required");
    const sessionId = String(resolution?.sessionId ?? "").trim();
    if (!sessionId) throw new Error("sessionId required");
    const turnId = String(resolution?.turnId ?? "").trim();
    if (!turnId) throw new Error("turnId required");
    const toolCallId = String(resolution?.toolCallId ?? "").trim();
    if (!toolCallId) throw new Error("toolCallId required");
    const action = resolution?.action;
    if (action !== "approve" && action !== "reject") {
      throw new Error("invalid plan approval action");
    }
    let targetPermissionMode: GlobalPermissionMode | undefined;
    if (action === "approve") {
      if (!isGlobalPermissionMode(resolution?.targetPermissionMode)) {
        throw Object.assign(new Error("targetPermissionMode is required for approval"), {
          errorCode: ErrorCodes.PLAN_PERMISSION_MODE_REQUIRED,
        });
      }
      targetPermissionMode = resolution.targetPermissionMode;
    }
    const version =
      typeof resolution?.version === "number" &&
      Number.isSafeInteger(resolution.version) &&
      resolution.version > 0
        ? resolution.version
        : undefined;
    const ackSha =
      resolution?.action === "approve" &&
      typeof resolution.acknowledgeModifiedSha256 === "string" &&
      resolution.acknowledgeModifiedSha256.trim()
        ? resolution.acknowledgeModifiedSha256.trim()
        : undefined;
    const result = await host.call<PlanResolutionResult>("plans.resolve", {
      proposalId, sessionId, turnId, toolCallId, action,
      ...(version !== undefined ? { version } : {}),
      ...(targetPermissionMode ? { targetPermissionMode } : {}),
      ...(ackSha ? { acknowledgeModifiedSha256: ackSha } : {}),
    });
    if (result.ok === false) return result;
    agentHostBridge?.settleApproval(proposalId, {
      decision: action,
      ...(targetPermissionMode ? { permissionMode: targetPermissionMode } : {}),
    });
    if (action === "approve") {
      const execution = executionFromResponse(result);
      if (execution) void dispatchApprovedPlan(execution);
      else void dispatchExecutionForProposal(proposalId);
    }
    if (action === "reject") {
      await sessionConfiguration?.flush(sessionId);
      agentHostBridge?.agentHost.kick(sessionId);
    }
    return result;
  });

}
