import { FILE_HOSTING_SECRET_REFS, isSteeringSkipResult, type AppSettings } from "@pi-desktop/shared";
import { resolveSessionWorkspace } from "./session-workspace";
import type { SessionSkillScopes } from "./session-skill-scopes";
import { readPrivateSubagentSkill } from "./subagent-private-skills";
import { userSkillsForSkillFailure } from "./skill-failure-catalog";
import { IPC, SUBAGENT_SKILL_PREFIX, type AgentEventEnvelope, type ComputerGrantView, type RemoteWorkspace, type UiMessage } from "@pi-desktop/shared";
import {
  findSubagentProviderSource,
  modelConfigWithBinding,
  loadInstructionChain,
  subagentProviderLookupError,
  classifySidecarCrash,
  sidecarCrashErrorCode,
} from "@pi-desktop/agent-runtime";
import {
  assertBuiltinSkillEnabled,
  loadBuiltinSkillBody,
} from "../builtin-skills";
import { createImageGenerationTool } from "../services/image-generation-service";
import { createComputerUseTool } from "../computer-use/service";
import { resolveComputerUseProvider } from "../computer-use/provider";
import type { ComputerCursorOverlay } from "../computer-use/cursor-overlay";
import { registerPluginDevTools } from "../plugin-dev-tools";
import { resolveLocalFile } from "../browser-view";
import { catalogModelConfigFor } from "../models-dev-catalog";
import { AgentSidecar } from "../agent-sidecar";
import { relaxedNetworkPolicyEnabled } from "../endpoint-policy";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { BrowserHost } from "../browser-host";
import type { InflightCheckpointer } from "@pi-desktop/host-runtime";
import { summarizeToolResult, type Logger } from "../logger";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import type { FinishTurn } from "./plans";
import type { SubagentSnapshotStore } from "./subagent-snapshot-store";
import { dispatchSubagentPersistence } from "./subagent-snapshot-rpc";
import { createPluginSubagentControl } from "./plugin-subagent-control";
import type { TaskTranscript } from "./task-transcript";
import { formatSkillToolContent, type LoadedSkillDocument } from "../skill-document";
import { currentSystemProxyRelayUrl } from "../network-proxy";
import type { ExpertServices } from "../experts";
import { clearActiveBackgroundSubagents, recordActiveBackgroundSubagents } from "./background-subagent-registry";

export type SidecarRuntimeDependencies = {
  runtimeState: RuntimeState;
  taskTranscript: TaskTranscript;
  subagentSnapshots: SubagentSnapshotStore;
  observeBackgroundResult?: (event: AgentEventEnvelope) => void;
  subagentContinuations?: ReturnType<typeof import("./subagent-continuations").createSubagentContinuationCoordinator>;
  steeringReplies: Set<string>;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  persistAgentEvent: (envelope: AgentEventEnvelope) => UiMessage | undefined;
  activeTurns: Map<string, string>;
  readPluginModelContext?: (params: Record<string, unknown>) => Promise<unknown>;
  approvedExecutionIdsBySession: Map<string, string>;
  claimedExecutionSessions: Map<string, string>;
  inflightCheckpointer: InflightCheckpointer;
  finishTurn: FinishTurn;
  finishApprovedExecution: (...args: any[]) => Promise<void>;
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  /**
   * Terminal identity, shared with the persistence pass. A terminal event for a
   * turn that no longer owns its session must not clear the current turn's state
   * in Agent Host or the renderer.
   */
  isStaleTerminalEvent: (envelope: AgentEventEnvelope) => boolean;
  isQuitting: () => boolean;
  dataDir: string;
  agentExtensions: AgentExtensionBridge;
  vendorOAuth: VendorOAuth;
  listRuntimeProviders: (includeDisabled?: boolean) => Promise<any[]>;
  modelsDevCatalog: ModelsDevCatalog;
  effectiveSubagentModelConfig: (...args: any[]) => any;
  browserHost: BrowserHost;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  skillScopes: Pick<SessionSkillScopes, "get" | "revokeAll">;
  refreshSubagentModels: ReturnType<typeof import("./session-launch").createSessionLaunchRuntime>["refreshSubagentModels"];
  loadUserSkillBody: (
    id: string,
    projectPath: string | null,
    sessionId: string,
  ) => Promise<LoadedSkillDocument | null>;
  activeUserSkills: (projectPath: string | undefined, remote?: RemoteWorkspace) => Promise<any[]>;
  disabledBuiltinSkills: () => Promise<string[]>;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentNetworkProxy: () => any;
  /** The agent's drawn cursor. Visualization only (ADR 0342 §10). */
  computerCursorOverlay: Pick<ComputerCursorOverlay, "apply">;
  /** Push the live computer-use grant to the renderer's indicator. */
  publishComputerGrant: (grant: ComputerGrantView | null) => void;
  /** Session Expert runtime bridge, skill loader, and confirmation broker. */
  getExpertServices?: () => ExpertServices | undefined;
};

export function createSidecarRuntime({
  runtimeState,
  taskTranscript,
  subagentSnapshots,
  observeBackgroundResult,
  subagentContinuations,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  activeTurns,
  readPluginModelContext,
  approvedExecutionIdsBySession,
  claimedExecutionSessions,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  finishApprovedExecution,
  superviseRestart,
  isQuitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  skillScopes,
  refreshSubagentModels,
  loadUserSkillBody,
  activeUserSkills,
  disabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
  computerCursorOverlay,
  publishComputerGrant,
  getExpertServices,
}: SidecarRuntimeDependencies): {
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  wireSidecar: (sidecar: AgentSidecar) => void;
  startSidecar: () => Promise<void>;
  crashedTurnCleanup: (sessionId: string) => Promise<void> | undefined;
} {
  const emitAgentEvent = (envelope: AgentEventEnvelope) => {
    // A terminal event for a turn that no longer owns its session must not clear
    // the current turn's state in Agent Host or the renderer. Persistence is a
    // separate call, so dropping it here still archives it as history.
    if (isStaleTerminalEvent(envelope)) return;
    taskTranscript.observe(envelope);
    const bridge = runtimeState.agentHostBridge;
    bridge?.ingest(envelope);
    if (!bridge?.requests?.defer(envelope)) sendToRenderer(IPC.event.agentMessage, bridge?.requests?.project(envelope) ?? envelope);
    // The live half of the plugin stream. Delivery is filtered inside the
    // runtime: only a plugin holding `desktop.control` with a live subscription
    // for this session receives it, and a plugin that is not subscribed pays
    // nothing but the map lookup.
    plugins.publishDesktopEvent({
      kind: "agent.event",
      sessionId: envelope.sessionId,
      payload: {
        ...envelope,
        hostRevision: runtimeState.agentHostBridge?.agentHost.sessionRevision(envelope.sessionId),
      },
    });
  };
  const activeToolCalls = new Map<string, {
    sessionId: string;
    toolCallId: string;
    toolName: string;
    startedAt: number;
    turnId?: string;
    parentToolCallId?: string;
    nestedParentToolCallId?: string;
    agentName?: string;
  }>();
  const toolKey = (sessionId: string, toolCallId: string) => `${sessionId}:${toolCallId}`;
  const crashCleanups = new Map<string, { turnId: string; done: Promise<void> }>();
  /**
   * A crashed turn whose session moved on can never finalize: the newer turn's
   * teardown is not this cleanup's to run, and the crashed turn's records must
   * not be left behind. The finalizer refuses the settlement for a turn that no
   * longer owns the session and drops exactly those records.
   */
  // The sidecar is dead, so this release path can never be reached while the
  // crashed sidecar's tail is unknown: callers pass the classified code down.
  const releaseCrashedTurn = (sessionId: string, crashedTurnId: string, errorCode: string) =>
    finishTurn(sessionId, "aborted", errorCode, {
      turnId: crashedTurnId,
    });

  /**
   * Unwind one session after the agent sidecar exited unexpectedly. Its own
   * function so the ownership re-check after each await is explicit: the session
   * can start a newer turn while this cleanup is suspended.
   */
  const settleCrashedSession = async (
    sessionId: string,
    crashedTurnId: string,
    // Classified by the caller from the dead sidecar's stderr tail: the
    // durable turn row names the real failure instead of an unrelated
    // plan-approval code (issue #1077).
    errorCode: string,
  ): Promise<void> => {
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    agentExtensions.cancelPrompts(sessionId);
    plugins.cancelSessionTools(sessionId, "Agent sidecar exited unexpectedly");
    const executionId = approvedExecutionIdsBySession.get(sessionId);
    const expertSvc = getExpertServices?.();
    expertSvc?.instances.cancelInFlight(sessionId);
    await expertSvc?.confirmations.cancelForSession(sessionId).catch(() => undefined);
    if (runtimeState.host) {
      await runtimeState.host.call("plans.abort", { sessionId }).catch(() => undefined);
    }
    // A newer turn may own the session by now; this cleanup is the old one's.
    // It must still not leave the crashed turn's records behind.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    // No final row is coming from a dead sidecar: keep whatever the reply had
    // streamed so far as an aborted transcript row (D299).
    await inflightCheckpointer.flush(sessionId);
    // The flush awaits too, so a newer turn can have started and checkpointed
    // while it ran. `settle` discards the session's pending checkpoint outright,
    // so it is reached only for the turn that still owns the session, and it is
    // called synchronously right after this check: no await in between.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    inflightCheckpointer.settle(sessionId);
    await finishTurn(sessionId, "aborted", errorCode, {
      recoverInflight: true,
      turnId: crashedTurnId,
      interruptionError: { code: errorCode, message: "Agent sidecar exited unexpectedly" },
    });
    if (executionId) {
      await finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
  };
  const wireSidecar = (s: AgentSidecar) => {

  s.onNotification((method, params) => {
    if (method === "native.agent.event") {
      // Native AgentSession already persisted the event to its canonical Pi
      // JSONL. It owns neither the Desktop outbox nor Host queue/turn state.
      sendToRenderer(IPC.event.agentMessage, params as AgentEventEnvelope);
      // Same live stream for plugin subscribers: this is the history a native
      // Pi session shows, so excluding it would leave a subscribed client with
      // a session that looks idle while it streams.
      plugins.publishDesktopEvent({
        kind: "agent.event",
        sessionId: (params as AgentEventEnvelope)?.sessionId,
        payload: params,
      });
      return;
    }
    if (method === "subagent.lifecycle" || method === "subagent.statusChanged" || method === "subagent.deliveriesReady") {
      if (runtimeState.sidecar !== s) return;
      if (method === "subagent.lifecycle") subagentContinuations?.lifecycle(s, params);
      else if (method === "subagent.deliveriesReady") subagentContinuations?.wake();
      else {
        recordActiveBackgroundSubagents(runtimeState, params);
        if (subagentContinuations) subagentContinuations.status(s, params);
        else sendToRenderer(IPC.event.subagentsChanged, params);
      }
      return;
    }
    if (method === "agent.diagnostic") {
      if (runtimeState.sidecar !== s) return;
      const diagnostic = params as { kind?: unknown; sessionId?: unknown; turnId?: unknown; requestId?: unknown; data?: unknown };
      const failure = diagnostic.kind === "compaction_failure";
      if ((failure || diagnostic.kind === "compaction_shape") && typeof diagnostic.sessionId === "string" &&
          typeof diagnostic.requestId === "string" && diagnostic.data && typeof diagnostic.data === "object") {
        logger.app("session", failure ? "warn" : "info", failure ? "context compaction failed" : "context compaction request shape", {
          sessionId: diagnostic.sessionId,
          ...(typeof diagnostic.turnId === "string" ? { turnId: diagnostic.turnId } : {}),
          requestId: diagnostic.requestId,
          event: failure ? "session.compaction.failed" : "session.compaction.request_shape",
          data: diagnostic.data,
        });
      }
      return;
    }
    if (method === "agent.event") {
      if (runtimeState.sidecar !== s) return;
      const envelope = params as AgentEventEnvelope;
      observeBackgroundResult?.(envelope);
      subagentContinuations?.observe(s, envelope);
      const event = envelope.event;
      if (event.type === "tool_start") {
        activeToolCalls.set(toolKey(envelope.sessionId, event.toolCallId), {
          sessionId: envelope.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          startedAt: envelope.ts,
          turnId: envelope.turnId,
          parentToolCallId: envelope.parentToolCallId,
          nestedParentToolCallId: envelope.nestedParentToolCallId,
          agentName: envelope.agentName,
        });
      } else if (event.type === "tool_end") {
        const key = toolKey(envelope.sessionId, event.toolCallId);
        const started = activeToolCalls.get(key);
        activeToolCalls.delete(key);
        const result = summarizeToolResult(event.result);
        const resultCode =
          typeof result.errorCode === "string"
            ? result.errorCode
            : typeof result.code === "string"
              ? result.code
              : undefined;
        const outcome = !event.isError ? "success" : isSteeringSkipResult(event.result) ? "skipped" : "error";
        logger.app(
          "tool",
          outcome === "error" ? "error" : "info",
          outcome === "skipped" ? "tool execution skipped" : event.isError ? "tool execution failed" : "tool execution completed",
          {
            sessionId: envelope.sessionId,
            turnId: envelope.turnId ?? started?.turnId,
            toolCallId: event.toolCallId,
            parentToolCallId: started?.parentToolCallId,
            nestedParentToolCallId: started?.nestedParentToolCallId,
            agentName: started?.agentName,
            ...(resultCode ? { code: resultCode } : {}),
            data: {
              toolName: started?.toolName ?? "unknown",
              outcome,
              durationMs: started
                ? Math.max(0, envelope.ts - started.startedAt)
                : undefined,
              result,
            },
          },
        );
      }
      emitAgentEvent(envelope);
      const persistedMessage = persistAgentEvent(envelope);
      if (persistedMessage) {
        // The renderer may have reloaded while a long-running tool was open.
        // Replay the completed row through the existing message_end contract so
        // it can append the row when the original tool_start is no longer in
        // the in-memory transcript.
        emitAgentEvent({
          ...envelope,
          event: { type: "message_end", message: persistedMessage },
        } satisfies AgentEventEnvelope);
      }
    }
    // permissions.request reaches the renderer once, via wireHost; the
    // sidecar no longer relays it (agent-sidecar.setHost filters it out).
  });
  s.onExit(({ code, signal, intentional, stderrTail }) => {
    if (runtimeState.sidecar !== s) return;
    if (!isQuitting()) void subagentSnapshots.ownerLost().catch(() => {
      logger.app("runtime", "warn", "subagent snapshot owner loss remains unconfirmed");
    });
    logger.flushChild("agent");
    const interruptedToolCalls = [...activeToolCalls.values()];
    activeToolCalls.clear();
    clearActiveBackgroundSubagents(runtimeState);
    runtimeState.sidecar = null;
    skillScopes.revokeAll();
    steeringReplies.clear();
    if (intentional || isQuitting()) return;
    void subagentContinuations?.exited(s, code != null || signal != null);
    for (const tool of interruptedToolCalls) {
      logger.app("tool", "error", "tool execution interrupted", {
        sessionId: tool.sessionId,
        turnId: tool.turnId,
        toolCallId: tool.toolCallId,
        parentToolCallId: tool.parentToolCallId,
        nestedParentToolCallId: tool.nestedParentToolCallId,
        agentName: tool.agentName,
        data: {
          toolName: tool.toolName,
          outcome: "interrupted",
          durationMs: Math.max(0, Date.now() - tool.startedAt),
          reason: "agent_sidecar_exit",
          exitCode: code,
          signal,
        },
      });
    }
    // Classify the exit once, from the child's own stderr tail, and carry the
    // verdict into every settlement and log line below: a heap-exhaustion death
    // must not read as an unrelated plan-approval interruption (issue #1077).
    const crash = classifySidecarCrash(stderrTail);
    const crashErrorCode = sidecarCrashErrorCode(crash.kind);
    // A sidecar crash closes live approval waiters before the replacement
    // sidecar starts. This prevents an old renderer response from waking a
    // dead runtime and records the durable turn as interrupted.
    for (const sessionId of [...activeTurns.keys()]) {
      // Snapshot the turn this cleanup belongs to before the awaits below: the
      // session can start a new turn while this one is still unwinding, and a
      // late cleanup must not settle or abort that newer turn.
      const crashedTurnId = activeTurns.get(sessionId);
      if (!crashedTurnId) continue;
      if (crashCleanups.get(sessionId)?.turnId === crashedTurnId) continue;
      const done = settleCrashedSession(sessionId, crashedTurnId, crashErrorCode).catch(async (error: unknown) => {
        logger.app("runtime", "warn", "crashed-turn settlement failed", {
          sessionId,
          data: String(error),
        });
        if (activeTurns.get(sessionId) === crashedTurnId) {
          await releaseCrashedTurn(sessionId, crashedTurnId, crashErrorCode).catch((releaseError) => {
            logger.app("runtime", "warn", "crashed-turn release failed", { sessionId, data: String(releaseError) });
          });
        }
      }).finally(() => {
        if (crashCleanups.get(sessionId)?.done === done) crashCleanups.delete(sessionId);
      });
      crashCleanups.set(sessionId, { turnId: crashedTurnId, done });
    }
    for (const [executionId] of claimedExecutionSessions) {
      void finishApprovedExecution(
        executionId,
        "interrupted",
        "PLAN_EXECUTION_INTERRUPTED",
      );
    }
    if (runtimeState.host) {
      void runtimeState.host
        .call<{ recovered?: Array<{ sessionId: string; message: UiMessage }> }>(
          "session.recoverRunningDelegations",
          { reason: "Agent sidecar exited unexpectedly" },
        )
        .then((res) => {
          for (const item of res?.recovered ?? []) {
            emitAgentEvent({
              sessionId: item.sessionId,
              turnId: item.message.taskId ?? "",
              ts: Date.now(),
              event: { type: "message_end", message: item.message },
            });
          }
        })
        .catch((error: unknown) => {
          logger.app("runtime", "warn", "running subagent crash recovery failed", {
            data: String(error),
          });
        });
    }
    logger.app("runtime", "error", "agent sidecar exited unexpectedly", {
      data: {
        exitCode: code,
        signal,
        stderrTail,
        crashKind: crash.kind,
        ...(crash.marker ? { crashMarker: crash.marker } : {}),
      },
    });
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "sidecar",
      restarting: true,
    });
    void superviseRestart("sidecar");
  });
  };
  const startSidecar = async (): Promise<void> => {
  void subagentSnapshots.initialize().catch(() => undefined);

  const s = new AgentSidecar((text) => logger.child("agent", text), dataDir);
  wireSidecar(s);
  const external = createPluginSubagentControl(plugins, (pluginId, sessionId) =>
    runtimeState.sidecar === s && !isQuitting() && sessionProjects.has(sessionId) &&
    pluginActiveInProject(pluginId, sessionProjects.get(sessionId)));
  s.setProxyMethodHandler("subagents.external.call", external.call);
  s.setProxyMethodHandler("subagents.resolveModels", async ({ sessionId, turnId, name }) => {
    if (typeof sessionId !== "string" || typeof turnId !== "string" || typeof name !== "string") return null;
    const current = () => runtimeState.sidecar === s && !isQuitting() && activeTurns.get(sessionId) === turnId && sessionProjects.has(sessionId);
    if (!current()) return null;
    const snapshot = await refreshSubagentModels(name, sessionProjects.get(sessionId) ?? undefined);
    if (!snapshot || !current()) return null;
    for (const row of Object.values(snapshot.providers)) {
      if (row.authKind === OAUTH_AUTH_KIND) s.addVendorAuthBinding(sessionId, row.id);
    }
    return snapshot;
  });
  s.onExit(() => external.close());
  s.setProxyMethodHandler("fileHosting.readSecret", async ({ secretRef }) => {
    const host = runtimeState.host;
    if (runtimeState.sidecar !== s || !host) throw new Error("文件托管宿主不可用");
    if (secretRef !== FILE_HOSTING_SECRET_REFS.tflink && secretRef !== FILE_HOSTING_SECRET_REFS.imgbed) {
      throw new Error("未知文件托管凭据");
    }
    return host.call<{ value: string | null }>("secrets.getForRuntime", { secretRef });
  });
  s.setSubagentPersistenceHandler(async (params) => {
    if (runtimeState.sidecar !== s) throw new Error("Stale subagent persistence owner");
    if (isQuitting() && !["commitSnapshot", "failExecution", "revokeExecution", "confirmEvents"].includes(String(params.operation))) {
      throw new Error("Subagent persistence is draining");
    }
    return dispatchSubagentPersistence(subagentSnapshots, params);
  });
  if (readPluginModelContext) {
    s.setPluginModelContextReader((params) => runtimeState.sidecar === s && !isQuitting()
      ? readPluginModelContext(params) : Promise.resolve({ contributions: [], hasProviders: true }));
  }
  s.setExpertBridge({
    beforeTurnFinish: (params) => {
      const svc = getExpertServices?.();
      if (!svc) throw Object.assign(new Error("expert bridge unavailable"), { errorCode: "EXPERT_UNAVAILABLE" });
      return svc.sidecarBridge.beforeTurnFinish(params);
    },
    requestConfirmation: (params) => {
      const svc = getExpertServices?.();
      if (!svc) throw Object.assign(new Error("expert bridge unavailable"), { errorCode: "EXPERT_UNAVAILABLE" });
      return svc.sidecarBridge.requestConfirmation(params);
    },
    cancelConfirmation: (params) => {
      const svc = getExpertServices?.();
      if (!svc) return Promise.resolve({ ok: true });
      return svc.confirmations
        .cancelForSession(params.sessionId, params.confirmationId)
        .then(() => ({ ok: true }));
    },
    executePrivateTool: (params) => {
      const svc = getExpertServices?.();
      if (!svc) throw Object.assign(new Error("expert bridge unavailable"), { errorCode: "EXPERT_UNAVAILABLE" });
      return svc.sidecarBridge.executePrivateTool(params);
    },
  });
  // The directory a session's file tools work in: its isolated worktree
  // (ADR 0329), project, or host-owned scratch directory (ADR 0124).
  const sessionFileRoot = async (sessionId: string): Promise<string | null> => {
    const host = runtimeState.host;
    return host ? (await resolveSessionWorkspace(host, sessionId)).path : null;
  };
  s.setProjectInstructionResolver(async ({ sessionId, projectPath, path, delegationId }) => {
    let instructionRoot = projectPath;
    if (delegationId && runtimeState.host) {
      const location = await runtimeState.host.call<{ path: string }>("worktree.location", { sessionId, delegationId });
      instructionRoot = location.path;
    }
    const instructions = instructionRoot?.startsWith("remote-project:")
      ? await loadInstructionChain(undefined) : await loadInstructionChain(instructionRoot, path);
    if (!projectPath || !runtimeState.host) return instructions;
    const project = sessionProjects.get(sessionId) ?? projectPath;
    const isolated = project !== instructionRoot;
    try {
      const result = await runtimeState.host.call<{
        context?: {
          roots?: Array<{ path?: string }>;
          instructions?: string;
        } | null;
      }>("project.group.context", { sessionId });
      const roots = result.context?.roots ?? [];
      const rootGuide = !isolated && roots.length > 1
        ? [
            `Primary root: ${roots[0]?.path ?? projectPath}`,
            ...roots.slice(1).map((root) => `Additional root: ${root.path ?? ""}`),
            "Use an absolute path when reading or editing an additional root.",
          ].join("\n")
        : "";
      const groupInstructions = result.context?.instructions?.trim();
      if (!rootGuide && !groupInstructions) return instructions;
      return {
        entries: [
          ...(instructions?.entries ?? []),
          ...(rootGuide
            ? [{ source: "ChatGPT Project folders", content: rootGuide }]
            : []),
          ...(groupInstructions
            ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
            : []),
        ],
      };
    } catch {
      return instructions;
    }
  });
    // Request auth for a vendor account (ADR 0098). The sidecar names a provider
  // row it was launched with; main resolves that row's account and returns a
  // short-lived `ModelAuth`. The refresh token never crosses this boundary.
  s.setTrustedExtensionBridge({
    publishCommands: (params) =>
      agentExtensions.publishCommands(
        String(params.sessionId ?? ""),
        Array.isArray(params.commands) ? (params.commands as any[]) : [],
      ),
    publishDiagnostics: (params) =>
      agentExtensions.publishDiagnostics(
        String(params.sessionId ?? ""),
        Array.isArray(params.diagnostics) ? (params.diagnostics as any[]) : [],
        Array.isArray(params.reports) ? (params.reports as any[]) : [],
      ),
    requestUi: (params) => agentExtensions.requestUi(params as any),
    configureModel: async (params) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const sessionId = String(params.sessionId ?? "").trim();
      const result = await runtimeState.host.call<{ session?: {
        providerId?: string;
        modelId?: string;
        thinkingLevel?: string;
      } | null }>("session.configure", {
        id: sessionId,
        mode: String(params.mode ?? "agent"),
        providerId: String(params.providerId ?? ""),
        modelId: String(params.modelId ?? ""),
        thinkingLevel: typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined,
      });
      if (result.session) {
        plugins.broadcastEvent("session:modelChanged", [{
          sessionId,
          modelKey: result.session.providerId && result.session.modelId
            ? `${result.session.providerId}/${result.session.modelId}`
            : null,
          thinkingLevel: result.session.thinkingLevel,
        }]);
      }
      return { ok: Boolean(result.session), session: result.session ?? null };
    },
    queuePush: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      return runtimeState.agentHostBridge.queue.push({
        sessionId: String(params.sessionId ?? ""),
        content: String(params.content ?? ""),
        ...(typeof params.idempotencyKey === "string" ? { idempotencyKey: params.idempotencyKey } : {}),
      });
    },
    queuePrioritize: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      await runtimeState.agentHostBridge.queue.prioritize(String(params.id ?? ""));
      return { ok: true };
    },
  });
  s.setVendorAuthResolver(async ({ providerId }) =>
    vendorOAuth.resolveAuth(providerId),
  );
  s.setSubagentModelResolver(async (key: string) => {
    const slash = key.indexOf("/");
    if (slash < 1) throw new Error("invalid model key");
    const providerPart = key.slice(0, slash);
    const modelId = key.slice(slash + 1);
    if (!modelId) throw new Error("empty model id");

    const allProviders = await listRuntimeProviders(true);
    const provider = findSubagentProviderSource(providerPart, allProviders);
    if (provider?.enabled === false) throw new Error(`provider "${provider.name}" is disabled`);
    if (!provider) {
      throw new Error(subagentProviderLookupError(providerPart, allProviders));
    }

    // Check if the model has availableForSubagents enabled
    const binding = provider.models?.find(
      (m: any) => m.id === modelId || m.id.toLowerCase() === modelId.toLowerCase(),
    );
    if (!binding?.availableForSubagents) {
      throw new Error(
        `model "${modelId}" on provider "${provider.name}" is not enabled for delegation`,
      );
    }

    const isVendorAccount = provider.authKind === OAUTH_AUTH_KIND;
    let apiKey = "";
    if (!isVendorAccount && provider.authKind !== "none") {
      const secret = await runtimeState.host!.call<{ value?: string }>(
        "providers.getSecret",
        { id: provider.id },
      );
      apiKey = secret?.value ?? "";
      if (!apiKey) throw new Error(`provider "${provider.name}" has no API key`);
    }

    await modelsDevCatalog.ensureLoaded();
    modelsDevCatalog.configureAccount(provider);
    let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
    let baseUrl = provider.baseUrl;
    let apiStyle = provider.apiStyle;
    if (isVendorAccount) {
      const vendorBinding = await vendorOAuth.bindingFor(provider.id, modelId);
      if (!vendorBinding) throw new Error(`vendor "${provider.name}" does not offer "${modelId}"`);
      baseUrl = vendorBinding.baseUrl ?? baseUrl;
      apiStyle = vendorBinding.apiStyle ?? apiStyle;
      catalogModelConfig =
        vendorBinding.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
          providerId: provider.id,
          vendorKey: provider.vendorKey,
          baseUrl: vendorBinding.baseUrl ?? provider.baseUrl,
          apiStyle: vendorBinding.apiStyle ?? provider.apiStyle,
          modelId,
        });
    } else {
      catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl: provider.baseUrl,
        apiStyle: provider.apiStyle,
        modelId,
      });
    }
    const { modelConfig, capabilities } = effectiveSubagentModelConfig(
      { ...provider, baseUrl, apiStyle },
      modelId,
      catalogModelConfig,
    );

    const settings = await runtimeState.host!.call<AppSettings>("settings.get");
    return {
      id: provider.id,
      name: provider.name,
      ...(baseUrl ? { baseUrl } : {}),
      modelId,
      apiKey,
      ...(provider.authKind ? { authKind: provider.authKind } : {}),
      ...(apiStyle ? { apiStyle } : {}),
      ...(provider.headers ? { headers: provider.headers } : {}),
      supportsReasoning: capabilities.supportsReasoning,
      supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
      fileHosting: settings.fileHosting,
    };
  });
  // Agent-driven work panel preview (D100): open a workspace HTML file in
  // the embedded browser; live reload keeps it current through later edits.
  s.setLocalTool("GenerateImages", createImageGenerationTool({
    dataDir,
    getHost: () => runtimeState.host,
    resolveAuth: providerId => vendorOAuth.resolveAuth(providerId),
    resolveImageModel: async (provider, modelId) => {
      await modelsDevCatalog.ensureLoaded();
      return modelsDevCatalog.findModelOfType("image", {
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
      });
    },
    // Fake-IP tolerance belongs to the network policy, not to the proxy switch.
    allowFakeIp: () => relaxedNetworkPolicyEnabled(),
  }));
  s.setLocalTool("Computer", createComputerUseTool({
    getHost: () => runtimeState.host,
    overlay: computerCursorOverlay,
    resolveProvider: async (binding) => {
      if (!runtimeState.host) return null;
      return resolveComputerUseProvider({
        host: runtimeState.host,
        binding,
        resolveAuth: providerId => vendorOAuth.resolveAuth(providerId),
      });
    },
    onGrant: publishComputerGrant,
    log: (message, data) => logger.app("runtime", "warn", message, data),
  }));
  s.setLocalTool("BrowserPreview", async ({ args, sessionId }) => {
    const raw = String((args as { path?: unknown })?.path ?? "").trim();
    if (!raw) {
      return {
        ok: false,
        isError: true,
        content: "BrowserPreview: `path` is required.",
      };
    }
    let roots: readonly string[];
    try {
      roots = await browserHost.getFileRoots(sessionId);
    } catch (error) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const file = roots.map((root) => resolveLocalFile(raw, root)).find((path) => path !== null);
    if (!file) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: "${raw}" does not resolve to an existing file inside this session's project or scratch directory.`,
      };
    }
    const preview = await browserHost.previewFile();
    if (!preview.ok) {
      return {
        ok: false,
        isError: true,
        content: preview.content,
      };
    }
    await browserHost.openTab({ path: file }, sessionId);
    return {
      ok: true,
      content: `Opened a new Browser tab for ${raw}. Its page stays available in the background, and live reload updates it when the file or sibling assets change.`,
    };
  });
  // Plugin skills (D174): the model loads a declared skill document by id.
  // Served in main because the plugin runtime — and the plugin directories —
  // live here, not in host-core.
  s.setLocalTool("Skill", async (input) => {
    const { args, sessionId, expertRole } = input;
    const id = String((args as { id?: unknown })?.id ?? "").trim();
    if (!id) {
      return {
        ok: false,
        isError: true,
        content: "Skill: `id` is required. Use an id from the Skills section.",
      };
    }
    if (id.startsWith(SUBAGENT_SKILL_PREFIX)) return readPrivateSubagentSkill(runtimeState, s, input, id);
    const projectPath = sessionProjects.get(sessionId) ?? null;
    try {
      await assertBuiltinSkillEnabled(id, disabledBuiltinSkills);
      const expertSkill = await getExpertServices?.()?.instances.loadExpertSkillBody(
        id,
        sessionId,
        expertRole ?? "main",
      );
      const skill: LoadedSkillDocument =
        expertSkill ??
        loadBuiltinSkillBody(id) ??
        (await loadUserSkillBody(id, projectPath, sessionId)) ??
        plugins.loadSkillBody(id);
      return {
        ok: true,
        content: formatSkillToolContent(skill),
      };
    } catch (error) {
      const userIds = (await userSkillsForSkillFailure({
        sessionId,
        projectPath,
        skillScopes,
        host: runtimeState.host,
        activeUserSkills,
      })).map((skill) => skill.id);
      const pluginIds = plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => skill.id);
      const available = [...userIds, ...pluginIds].join(", ");
      return {
        ok: false,
        isError: true,
        content: `Skill: ${error instanceof Error ? error.message : String(error)}.${
          available ? ` Available skills: ${available}.` : ""
        }`,
      };
    }
  });
  // Plugin authoring (D171): scaffold, validate and package a plugin without
  // leaving the session. Paths stay inside the open workspace.
  registerPluginDevTools(s, {
    resolveWorkspace: async (sessionId) => {
      try {
        return await sessionFileRoot(sessionId);
      } catch {
        return null;
      }
    },
    registerDevPlugin: async (path) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const loaded = await runtimeState.host.call<{ plugin?: { permissions?: string[] } }>(
        "plugins.loadDev",
        { path },
      );
      return loaded.plugin?.permissions ?? [];
    },
    loadPlugin: async (path, permissions) => {
      const manifest = await plugins.loadFromPath(path, permissions ?? [], {
        development: true,
      });
      plugins.watchDevPlugin(manifest.id);
      for (const toast of plugins.drainToasts()) {
        sendToRenderer(IPC.event.toast, { message: toast });
      }
      sendToRenderer(IPC.event.pluginChanged,{ reason: "scaffold" });
    },
  });
  try {
    await s.call("sidecar.configure", {
      hostBinary: runtimeState.host?.binaryPath,
      dataDir,
      networkProxy: currentNetworkProxy(),
      systemProxyRelayUrl: currentSystemProxyRelayUrl(),
    });
    if (isQuitting() || s.isClosed()) throw new Error("sidecar closed during configuration");
    if (runtimeState.host) s.setHost(runtimeState.host);
    clearActiveBackgroundSubagents(runtimeState);
    runtimeState.sidecar = s;
  } catch (error) {
    external.close();
    await s.dispose();
    throw error;
  }
  logger.app("runtime", "info", "agent sidecar configured");
  subagentContinuations?.wake();
  };
  return { emitAgentEvent, wireSidecar, startSidecar, crashedTurnCleanup: (id) => crashCleanups.get(id)?.done };
}
