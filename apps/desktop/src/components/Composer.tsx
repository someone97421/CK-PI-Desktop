import { isRemoteSession, sessionAllows, usesRemoteWorkspace } from "../lib/remote-session-safety";
import { inheritedSessionModelBinding } from "../lib/session-model";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import type {
  PermissionMode,
} from "@pi-desktop/shared";
import {
  KEYBOARD_SHORTCUTS,
  imageGenerationBindings,
  appDefaultThinkingLevel,
  initialThinkingLevelForBinding,
  initialThinkingLevelForUnmatchedModel,
  isImageOnlyChatModel,
  isLocalEngineBaseUrl,
  keybindingDisplayParts,
  modelMatchesFilter,
  normalizeLargePasteThreshold,
  resolveKeybinding,
  type ShortcutPlatform,
} from "@pi-desktop/shared";
import { useAppStore } from "../stores/app-store";
import { sessionWorkspacePath } from "../lib/session-workspace";
import { latestTurnContextInspector } from "../lib/latest-turn-context";
import { api } from "../lib/api";
import { isActivePlanExecution, isSessionInPlanDrafting, pendingRevisionPlan } from "../lib/plan-mode-state";
import { headAsk, queuedAskCount } from "../lib/pending-asks";
import type { QueuedPrompt } from "../lib/queued-prompts";
import { composerModelDisplayName, sameComposerModelId } from "../lib/composer-models";
import { sessionFastModeActive } from "../lib/fast-mode-command";
import {
  resolveComposerThinkingProvider,
} from "../lib/session-thinking";
import { ComposerAutocomplete } from "./ComposerAutocomplete";
import { AskToolCard } from "./AskToolCard";
import { ExitWritingPlan, PlanApprovalBar } from "./PlanApprovalBar";
import { TaskDock } from "./TaskDock";
import { ModeRunStatusBar } from "../features/modes/ModeRunStatusBar";
import { GoalBar, useSessionGoal } from "../features/goals/GoalBar";
import { ExpertUnavailableBanner } from "../features/experts/ExpertUnavailableBanner";
import { ExpertConfirmationCard } from "../features/experts/ExpertConfirmationCard";
import { useComposerExpertState } from "../features/experts/useComposerExpertState";
import {
  isPermissionMode,
  isThinkingLevel,
  thinkingLevelForProvider,
  thinkingProviderForModel,
  type ComposerPrefill,
} from "../features/chat/composer/model";
import { editorSelectionRange } from "../features/chat/composer/editor";
import { useComposerAttachments } from "../features/chat/composer/hooks/useComposerAttachments";
import { useComposerCompletions } from "../features/chat/composer/hooks/useComposerCompletions";
import { useComposerDraft } from "../features/chat/composer/hooks/useComposerDraft";
import { useComposerTaskChip } from "../features/chat/composer/hooks/useComposerTaskChip";
import { stripTaskChipFromDraft } from "../features/chat/composer/task-chip";
import { useComposerInputHistory } from "../features/chat/composer/hooks/useComposerInputHistory";
import { usePluginComposerBridge } from "../features/chat/composer/hooks/usePluginComposerBridge";
import { useComposerSuggestion } from "../features/chat/composer/hooks/useComposerSuggestion";
import { useComposerSubmit } from "../features/chat/composer/hooks/useComposerSubmit";
import { useComposerTransforms } from "../features/chat/composer/hooks/useComposerTransforms";
import { ComposerInput } from "../features/chat/composer/ComposerInput";
import { useComposerModelMenu } from "../features/chat/composer/hooks/useComposerModelMenu";
import { ComposerToolbar } from "../features/chat/composer/ComposerToolbar";
import { VoiceRecorder } from "../features/chat/composer/VoiceRecorder";
import { recordingTarget } from "../features/chat/composer/voice-model";
import { useVoiceSubmission } from "../features/chat/composer/hooks/useVoiceSubmission";
import { ComputerUseIndicator } from "../features/computer-use/ComputerUseIndicator";
import { ComposerStatus } from "../features/chat/composer/ComposerStatus";
import { SubagentStrip } from "../features/chat/composer/SubagentStrip";
import { useComposerPlaceholder } from "../hooks/useComposerPlaceholder";

const EMPTY_QUEUED_PROMPTS: QueuedPrompt[] = [];

export {
  THINKING_LEVELS,
  thinkingLevelForProvider,
  thinkingProviderForModel,
  type ComposerPrefill,
} from "../features/chat/composer/model";

export function Composer({
  variant = "docked",
  prefill,
}: {
  variant?: "home" | "docked";
  prefill?: ComposerPrefill | null;
}) {
  const { t } = useTranslation();
  const sendPrompt = useAppStore((s) => s.sendPrompt);
  const sendPlanRevision = useAppStore((s) => s.sendPlanRevision);
  const steerPrompt = useAppStore((s) => s.steerPrompt);
  const removeQueuedPrompt = useAppStore((s) => s.removeQueuedPrompt);
  const moveQueuedPrompt = useAppStore((s) => s.moveQueuedPrompt);
  const editQueuedPrompt = useAppStore((s) => s.editQueuedPrompt);
  const sendQueuedNow = useAppStore((s) => s.sendQueuedNow);
  const abort = useAppStore((s) => s.abort);
  const isRunning = useAppStore((s) => s.isRunning);
  const planningState = useAppStore((s) =>
    s.activeSessionId ? s.planningStates[s.activeSessionId] : undefined,
  );
  const settings = useAppStore((s) => s.settings);
  const plugins = useAppStore((s) => s.plugins);
  const imageGenerationCandidates = useMemo(
    () => imageGenerationBindings(settings?.imageGenerationModels, settings?.imageGeneration),
    [settings?.imageGenerationModels, settings?.imageGeneration],
  );
  const sessions = useAppStore((s) => s.sessions);
  const activeSessionId = useAppStore((s) => s.activeSessionId);
  const activeSessionSummary = sessions.find(
    (session) => session.id === activeSessionId,
  );
  const capabilitySession = activeSessionSummary ?? (activeSessionId?.startsWith("remote:") ? { id: activeSessionId } : undefined);
  const composerTransforms = useMemo(
    () =>
      (sessionAllows(capabilitySession, "canUseLocalTools") ? plugins : [])
        .filter((plugin) => plugin.enabled && plugin.status === "ready")
        .flatMap((plugin) => plugin.composerTransforms ?? []),
    [plugins, activeSessionSummary, activeSessionId],
  );
  const remoteSession = isRemoteSession(capabilitySession);
  const localToolsAllowed = sessionAllows(capabilitySession, "canUseLocalTools");
  const attachmentsAllowed = sessionAllows(capabilitySession, "canAttach");
  const promptAllowed = sessionAllows(capabilitySession, "canPrompt");
  const nativeSession = activeSessionSummary?.source === "pi-native";
  const nativeReadOnly =
    nativeSession && activeSessionSummary.capabilities?.canPrompt !== true;
  const nativeInputBlocked = nativeReadOnly || !promptAllowed || ((nativeSession || remoteSession) && isRunning);
  const hasAnnotations = useAppStore((s) =>
    localToolsAllowed && Boolean(s.activeSessionId && s.responseAnnotations[s.activeSessionId]?.length),
  );
  const hostWorkspacePath = useAppStore((s) => s.workspace?.path ?? null);
  const workspaceRemote = useAppStore((s) => Boolean(s.workspace?.remote));
  const draftTemporaryWorkspacePath = useAppStore((s) => s.draftTemporaryWorkspacePath);
  const workspacePath = remoteSession ? "" : sessionWorkspacePath(
    activeSessionSummary,
    draftTemporaryWorkspacePath ?? hostWorkspacePath,
  ) ?? "";
  const providers = useAppStore((s) => s.providers);
  const providerModels = useAppStore((s) => s.providerModels);
  const liveContextWindows = useAppStore((s) => s.liveContextWindows);
  const setLiveContextWindow = useAppStore((s) => s.setLiveContextWindow);
  const liveMessages = useAppStore((s) => s.messages);
  const agentStatus = useAppStore((s) => s.activeSessionId ? s.agentStatuses[s.activeSessionId] : undefined);
  const sessionCompactions = useAppStore((s) =>
    s.activeSessionId ? s.sessionCompactions[s.activeSessionId] : undefined,
  );
  // One inspector in the composer toolbar, always the newest turn with usage.
  const composerContextUsage = useMemo(
    () =>
      latestTurnContextInspector(
        liveMessages,
        providerModels,
        providers,
        sessionCompactions,
        activeSessionSummary,
        liveContextWindows,
      ),
    [liveMessages, providerModels, providers, sessionCompactions, activeSessionSummary, liveContextWindows],
  );
  const latestTask = useMemo(() => {
    for (let index = liveMessages.length - 1; index >= 0; index--) {
      const task = liveMessages[index]?.task;
      if (task) return task;
    }
    return undefined;
  }, [liveMessages]);
  const currentTask = latestTask?.status === "running"
    && (!agentStatus?.currentTurnId || latestTask.id === agentStatus.currentTurnId) ? latestTask : undefined;
  const activeRunTiming = (agentStatus?.currentTurnId
    && (!latestTask || latestTask.id === agentStatus.currentTurnId) ? agentStatus.runTiming : undefined)
    ?? currentTask?.runTiming;
  const taskStartedAt = currentTask?.startedAt ? Date.parse(currentTask.startedAt) : NaN;
  const activeRunStartedAt = Number.isFinite(taskStartedAt) ? taskStartedAt : undefined;
  const loadProviderModels = useAppStore((s) => s.loadProviderModels);
  useEffect(() => {
    return api.onProviderContextChanged(({ providerId, modelId, contextWindow, baseUrl, probeStartedAt }) => {
      setLiveContextWindow(providerId, modelId, contextWindow, { baseUrl, probeStartedAt });
    });
  }, [setLiveContextWindow]);
  useEffect(() => {
    const providerId = activeSessionSummary?.providerId;
    const provider = providers.find((candidate) => candidate.id === providerId);
    if (!providerId || !provider) return;
    if (!isLocalEngineBaseUrl(provider.baseUrl)) return;
    void loadProviderModels(providerId);
  }, [activeSessionSummary?.providerId, activeSessionSummary?.modelId, loadProviderModels, providers]);
  const configureActiveSession = useAppStore((s) => s.configureActiveSession);
  const showToast = useAppStore((s) => s.showToast);
  const subagentSessionId = localToolsAllowed && !nativeSession && !remoteSession ? activeSessionId : null;
  const [subagentSetting, setSubagentSetting] = useState<{ sessionId: string; enabled: boolean }>();
  const subagentWrite = useRef(false);
  const [subagentSaving, setSubagentSaving] = useState(false);
  const subagentsEnabled = subagentSetting?.sessionId === subagentSessionId ? subagentSetting?.enabled : undefined;
  useEffect(() => {
    if (!subagentSessionId) return;
    let cancelled = false;
    void api.sessionSubagents(subagentSessionId).then(({ enabled }) => {
      if (!cancelled) setSubagentSetting({ sessionId: subagentSessionId, enabled });
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [subagentSessionId]);
  const toggleSubagents = async () => {
    if (!subagentSessionId || subagentsEnabled === undefined || subagentWrite.current) return;
    subagentWrite.current = true;
    setSubagentSaving(true);
    try {
      const { enabled } = await api.sessionSubagents(subagentSessionId, !subagentsEnabled);
      if (useAppStore.getState().activeSessionId === subagentSessionId) {
        setSubagentSetting({ sessionId: subagentSessionId, enabled });
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    } finally {
      subagentWrite.current = false;
      setSubagentSaving(false);
    }
  };
  const composerPrefill = useAppStore((s) => s.composerPrefill);
  const clearComposerPrefill = useAppStore((s) => s.clearComposerPrefill);
  const planCheckpoint = useAppStore((s) =>
    s.activeSessionId ? s.planCheckpoints[s.activeSessionId] : undefined,
  );
  const pendingPlan = useAppStore((s) =>
    s.activeSessionId ? s.pendingPlans[s.activeSessionId] : undefined,
  );
  const approvalPending = planCheckpoint?.status === "pending";
  const revisionPlan = pendingRevisionPlan(activeSessionSummary, planCheckpoint, pendingPlan);
  const approvalBlocksInput = approvalPending && !revisionPlan;
  const pendingAsk = useAppStore((s) =>
    headAsk(s.pendingAsks, s.activeSessionId),
  );
  const queuedAsks = useAppStore((s) =>
    queuedAskCount(s.pendingAsks, s.activeSessionId),
  );
  const queuedPrompts = useAppStore((s) =>
    s.activeSessionId
      ? s.queuedPrompts[s.activeSessionId] ?? EMPTY_QUEUED_PROMPTS
      : EMPTY_QUEUED_PROMPTS,
  );

  const durableGoal = useSessionGoal(localToolsAllowed && !nativeSession && !remoteSession ? activeSessionId : null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [modeOpen, setModeOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const composerTransformInvalidateRef = useRef<() => void>(() => {});
  const composerShellRef = useRef<HTMLDivElement>(null);
  const dockRef = useRef<HTMLDivElement>(null);
  const submittingDrafts = useRef(new Set<string>());
  const publishedDockHeightRef = useRef(-1);

  const invalidateComposerTransforms = () => {
    composerTransformInvalidateRef.current();
  };

  const draft = useComposerDraft({
    variant,
    activeSessionId,
    workspacePath,
    sessions,
    composerPrefill,
    clearComposerPrefill,
    prefill,
    t,
    invalidateComposerTransforms,
    inputBlocked: approvalBlocksInput || nativeInputBlocked,
  });
  const {
    ref,
    draftKey,
    referenceSessionId,
    value,
    setValue,
    valueRef,
    cursor,
    setCursor,
    composing,
    setComposing,
    inputFocused,
    setInputFocused,
    activeFileReferences,
    fileReferencesRef,
    applyEditorDraft,
    snapshotReferences,
    draftSnapshot,
    draftRevision,
    clearDraftForKey,
    restoreDraftForKey,
    persistDraft,
    commitEditorDom,
    readLiveDraft,
    insertNewlineInEditor,
    handleInput,
  } = draft;
  const taskChip = useComposerTaskChip({
    draft,
    t,
    invalidateComposerTransforms,
  });
  const inputHistory = useComposerInputHistory({
    draftKey,
    referenceSessionId,
    draft,
  });

  const largePasteThreshold = normalizeLargePasteThreshold(
    settings?.largePasteThreshold,
  );
  const attachments = useComposerAttachments({
    invalidateComposerTransforms,
    inputBlocked: approvalBlocksInput || nativeSession,
    attachmentsAllowed,
    activeSessionId,
    draftKey,
    largePasteThreshold,
    largePasteAsFile: !usesRemoteWorkspace(activeSessionSummary, activeSessionId, workspaceRemote),
    t,
    draft: {
      ref,
      valueRef,
      fileReferencesRef: draft.fileReferencesRef,
      applyEditorDraft,
      snapshotReferences,
      commitEditorDom,
    },
  });
  const {
    pasting,
    dropTargetActive,
    droppedDirectories,
    pickAndAttach,
    copySelection,
    pasteClipboardFiles,
    onComposerDragEnter,
    onComposerDragOver,
    onComposerDragLeave,
    onComposerDrop,
    openDroppedFolderAsProject,
    insertDroppedDirectoryPaths,
    dismissDroppedDirectories,
  } = attachments;
  const executionActive = isActivePlanExecution(planCheckpoint);
  const runActive = isRunning || executionActive;
  const inputBlocked = approvalBlocksInput || pasting || nativeInputBlocked;
  const controlsBlocked = approvalPending || nativeSession || !sessionAllows(capabilitySession, "canConfigureModel");
  // SubmitPlan terminates its turn. Wait for its terminal event before starting the revision.
  const sendBlocked = inputBlocked || (Boolean(revisionPlan) && isRunning);
  // Edit returns one queued row to the composer. The row is removed and its
  // captured draft becomes the input, so the input must be empty first: the
  // live read is the only current source (the draft cache is not per keystroke).
  const handleEditQueuedPrompt = (id: string) => {
    if (readLiveDraft().trim() || activeFileReferences.length) {
      showToast(t("chat.editQueuedPromptBusy"), { variant: "info" });
      return;
    }
    editQueuedPrompt(id);
  };
  const [pendingHomeSend, setPendingHomeSend] = useState<{ draftKey: string; hostWorkspacePath: string | null }>();
  const sendingFromHome = !activeSessionId && pendingHomeSend?.draftKey === draftKey &&
    pendingHomeSend.hostWorkspacePath === hostWorkspacePath;
  const waitingForFirstResponse =
    isRunning && agentStatus?.activity?.phase === "waiting-model";
  // A plugin suggestion takes the place of ordinary guidance (ADR 0333).
  const pluginSuggestion = useComposerSuggestion();
  const suggestion = approvalPending || sendingFromHome ? null : pluginSuggestion;
  const composerPlaceholder = useComposerPlaceholder({
    activeSessionId,
    running: isRunning,
    allowIdleRotation: value.length === 0 && !composing && !revisionPlan && !suggestion && !sendingFromHome,
    messages: liveMessages,
    waitingForFirstResponse,
    currentTurnId: agentStatus?.currentTurnId,
  });
  const shortcutDefinition = KEYBOARD_SHORTCUTS.find(
    (shortcut) => shortcut.id === "openPluginLauncher",
  );
  const shortcutPlatform = (window.piDesktop?.platform ?? "darwin") as ShortcutPlatform;
  const shortcutBinding = shortcutDefinition
    ? resolveKeybinding(shortcutDefinition, settings?.keybindings, shortcutPlatform)
    : null;
  const shortcutLabel = shortcutBinding
    ? keybindingDisplayParts(shortcutBinding, shortcutPlatform).join(
        shortcutPlatform === "darwin" ? "" : "+",
      )
    : t("settings.shortcutUnbound");
  const compactHintKeys = [
    "chat.placeholderPluginShortcut",
    "chat.placeholderPluginPurpose",
    "chat.placeholderFunctionalHint",
  ] as const;
  const compactHintKey = compactHintKeys[composerPlaceholder.compactIndex % compactHintKeys.length];
  const compactHintText = sendingFromHome ? `${t("chat.sendNowPending")}…` : t(compactHintKey, { shortcut: shortcutLabel });
  const runtimeMetrics = composerPlaceholder.metrics;
  const placeholderText = revisionPlan
    ? t("plan.revisionPrompt")
    : isRunning
      ? t(
          runtimeMetrics?.estimated
            ? "chat.placeholderRuntimeMetricsEstimated"
            : "chat.placeholderRuntimeMetrics",
          {
            seconds: ((runtimeMetrics?.ttftMs ?? 0) / 1000).toFixed(1),
            tps: runtimeMetrics?.tps || t("chat.usageThroughputUnavailable"),
          },
        )
      : compactHintText;
  const placeholderRotationKey = revisionPlan
    ? `${variant}-revision`
    : isRunning
      ? `${variant}-runtime`
      : `${variant}-idle-${composerPlaceholder.compactIndex}`;


  const activeSession = activeSessionSummary;
  const draftConfiguration = useAppStore((s) => s.draftConfiguration);
  const {
    activeExpertConfirmation,
    expertConfirmationPending,
    expertUnavailable,
    allowedBaseModes,
    mode,
    sessionTaskKind,
  } = useComposerExpertState({
    activeSessionId,
    activeSession,
    durableGoal,
    draftMode: draftConfiguration?.mode,
    defaultMode: settings?.defaultMode,
  });
  // Only the builtin Plan negotiates a proposal; Goal runs as a staged mode.
  const planningLive =
    isRunning &&
    planningState === "planning" &&
    (mode === "plan" || isSessionInPlanDrafting(activeSession));
  // Permission mode (D115/D132): inherited sessions still resolve through the
  // global setting, but the composer presents only the effective mode.
  const globalPermissionMode: PermissionMode =
    settings?.defaultPermissionMode ?? "auto";
  const sessionPermissionMode: PermissionMode = activeSession
    ? isPermissionMode(activeSession.permissionMode)
      ? activeSession.permissionMode
      : "inherit"
    : isPermissionMode(draftConfiguration?.permissionMode)
      ? draftConfiguration.permissionMode
      : "inherit";
  const effectivePermissionMode: Exclude<PermissionMode, "inherit"> =
    sessionPermissionMode === "inherit"
      ? (globalPermissionMode as Exclude<PermissionMode, "inherit">)
      : sessionPermissionMode;
  const composerPermissionMode: Exclude<PermissionMode, "inherit"> =
    mode === "goal" ? "auto" : effectivePermissionMode;
  const recentModels = useAppStore((s) => s.recentModels);
  const selectedModel = remoteSession ? { providerId: activeSession?.providerId, modelId: activeSession?.modelId } : inheritedSessionModelBinding({
    draft: activeSession ?? draftConfiguration,
    settings,
    providers,
    recentModels,
  });
  const provider = providers.find(candidate => candidate.id === selectedModel.providerId);
  const modelId = selectedModel.modelId;
  const selectedModelCatalog = provider ? providerModels[provider.id] : undefined;
  const catalogThinkingProvider = thinkingProviderForModel(
    provider,
    modelId,
    selectedModelCatalog,
  );
  const thinkingProvider = resolveComposerThinkingProvider({
    provider,
    modelId,
    activeSession,
    catalogThinkingProvider,
  });
  const selectedBinding = provider?.models.find((candidate) =>
    sameComposerModelId(candidate.id, modelId ?? ""),
  );
  const selectedModelInfo = selectedModelCatalog?.find((candidate) =>
    sameComposerModelId(candidate.modelId, modelId ?? ""),
  );
  // A draft without a session starts at the selected model's stored default
  // thinking level, clamped onto that binding's enabled ladder.
  const draftThinkingLevel = selectedModelInfo?.catalogSource === "models.dev"
    ? initialThinkingLevelForBinding(
        selectedBinding,
        thinkingProvider?.supportedThinkingLevels,
      )
    : initialThinkingLevelForUnmatchedModel(
        selectedBinding,
        thinkingProvider?.supportedThinkingLevels,
      );
  const sessionThinkingLevel =
    activeSession?.thinkingLevel ??
    (!activeSession ? draftConfiguration?.thinkingLevel : undefined) ??
    (!activeSession ? appDefaultThinkingLevel(settings, provider?.id, modelId) : undefined) ??
    draftThinkingLevel;
  const configuredThinkingLevel = isThinkingLevel(sessionThinkingLevel)
    ? sessionThinkingLevel
    : "off";
  const thinkingLevel = thinkingLevelForProvider(
    thinkingProvider,
    configuredThinkingLevel,
  );
  const thinkingLabel = thinkingLevel;
  const modelLabel = modelId
    ? composerModelDisplayName(provider, modelId)
    : t("chat.model");
  const modelMenu = useComposerModelMenu({
    configureActiveSession,
    mode,
    activeSessionId,
    provider,
    modelId,
    thinkingProvider,
    thinkingLevel,
    controlsBlocked,
  });
  const modelReady = remoteSession ? promptAllowed : nativeSession
    ? activeSessionSummary.capabilities?.canPrompt === true
    : !!provider &&
      provider.enabled &&
      !!modelId &&
      // Same eligibility session launch enforces: the discovered/catalog row's
      // output modalities decide, so canSend and launch cannot disagree (#2253).
      !isImageOnlyChatModel(
        imageGenerationCandidates,
        provider.id,
        modelId,
        selectedModelInfo,
      ) &&
      (provider.hasSecret || provider.authKind === "none");
  const target = recordingTarget(provider, selectedBinding, providers, settings?.audioEnhancement);
  let pointingVision = selectedBinding?.supportsImages ?? (selectedModelInfo && modelMatchesFilter(selectedModelInfo, "vision"));
  if (pointingVision === false && target && target.model !== selectedBinding) {
    const info = providerModels[target.provider.id]?.find(candidate => sameComposerModelId(candidate.modelId, target.model.id));
    pointingVision = target.model.supportsImages ?? (info && modelMatchesFilter(info, "vision"));
  }
  const voice = useVoiceSubmission(draft,
    modelReady && !sendBlocked && !nativeSession && !remoteSession && !revisionPlan && attachmentsAllowed && !!target,
    JSON.stringify([provider?.id, modelId, provider?.apiStyle, target?.provider.id, target?.model.id, target?.provider.apiStyle, target?.model.maxInlineAudioMB, target?.uploadsRecording]),
    !!target?.uploadsRecording, submittingDrafts.current);
  const enterToSend = settings?.enterToSend ?? true;
  const nonTaskReferences = activeFileReferences.filter((reference) => reference.kind !== "task");
  const draftBodyWithoutTaskChip = stripTaskChipFromDraft(value, activeFileReferences).value;
  const hasDraftContent =
    Boolean(draftBodyWithoutTaskChip.trim() || nonTaskReferences.length) || (!revisionPlan && hasAnnotations);

  useEffect(() => {
    if (!controlsBlocked) return;
    setPlusOpen(false);
    setModeOpen(false);
    setPermissionOpen(false);
  }, [controlsBlocked]);

  const composerTransformController = useComposerTransforms({
    transforms: composerTransforms,
    value,
    draftKey,
    activeSessionId,
    providerId: provider?.id,
    modelId,
    sendBlocked,
    activeFileReferences,
    draft: { ref, setValue, setCursor },
    showToast,
  });
  composerTransformInvalidateRef.current = composerTransformController.invalidate;

  // 首页先清空草稿，再异步创建会话；已有会话会直接显示本地消息。
  const sendFromHome: typeof sendPrompt = async (...args) => {
    const pending = { draftKey, hostWorkspacePath };
    setPendingHomeSend(current => current ?? pending);
    try {
      return await sendPrompt(...args);
    } finally {
      setPendingHomeSend(current => current === pending ? undefined : current);
    }
  };

  const submitController = useComposerSubmit({
    value,
    draftKey,
    activeSessionId,
    modelReady,
    invalidateComposerTransforms,
    sendBlocked: sendBlocked || expertUnavailable,
    localCommandsAllowed: localToolsAllowed && !approvalPending && !expertUnavailable,
    steeringAllowed: sessionAllows(capabilitySession, "canSteer") && !expertConfirmationPending,
    expertConfirmationPending,
    pasting,
    activeFileReferences,
    t,
    sendPrompt: revisionPlan
      ? (content, draft) => sendPlanRevision(revisionPlan, content, draft)
      : activeSessionId ? sendPrompt : sendFromHome,
    steerPrompt,
    sendQueuedNow,
    queuedPrompts,
    showToast,
    onActivateTaskChip: taskChip.activateTaskChip,
    recordHistory: inputHistory.record,
    draft: {
      ref,
      draftSnapshot,
      draftRevision,
      clearDraftForKey,
      restoreDraftForKey,
    },
  });
  const { submit } = submitController;

  // Both submit entry points (the composer's Enter and the toolbar's Send)
  // leave history browsing before the draft is cleared.
  const submitFromComposer = async (steering?: boolean) => {
    // A second submit must not take over draft restoration while rejection is in flight.
    if (submittingDrafts.current.has(draftKey)) return;
    inputHistory.exitBrowsing();
    if (!revisionPlan) return submit(steering);
    submittingDrafts.current.add(draftKey);
    try {
      await submit(false);
    } finally {
      submittingDrafts.current.delete(draftKey);
    }
  };

  const completions = useComposerCompletions({
    value,
    cursor,
    composing,
    enabled: !inputBlocked && !approvalPending && localToolsAllowed,
    agentsEnabled: (mode === "agent" || mode === "ptc") && (!subagentSessionId || subagentsEnabled === true),
    agentMode: mode,
    referenceSessionId,
    fileReferencesRef,
    applyEditorDraft,
    handleInput,
    invalidateComposerTransforms,
    onActivateTaskChip: taskChip.activateTaskChip,
  });

  // Plugin draft and attachment actions reach this composer while it takes input.
  usePluginComposerBridge({ ...draft, inputBlocked: inputBlocked || approvalPending, enabled: localToolsAllowed });

  // Keep the transcript's bottom reserve in sync with the composer's real
  // height (it grows with multi-line input) so the last message sits just
  // above the box instead of far below it.
  useEffect(() => {
    const el = dockRef.current;
    if (!el) return;
    // Setting a custom property on documentElement invalidates style for the
    // whole document, so an unchanged dock height must not be republished.
    const publish = () => {
      const h = Math.round(el.getBoundingClientRect().height);
      if (h === publishedDockHeightRef.current) return;
      publishedDockHeightRef.current = h;
      document.documentElement.style.setProperty(
        "--composer-dock-height",
        `${h}px`,
      );
    };
    publish();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(publish);
    ro.observe(el);
    return () => ro.disconnect();
  }, [variant]);

  return (
    <div
      ref={dockRef}
      className={`composer-dock composer-dock-${variant}`}
      data-composer-dock={variant}
    >
      <div className="composer-stack">
        {activeSessionId && localToolsAllowed ? <TaskDock sessionId={activeSessionId} /> : null}
        {activeSessionId && (localToolsAllowed && !nativeSession && !remoteSession
          ? <GoalBar sessionId={activeSessionId} goal={durableGoal} />
          : <ModeRunStatusBar sessionId={activeSessionId} />)}
        {planCheckpoint?.status === "pending" ? (
          <PlanApprovalBar proposal={planCheckpoint} />
        ) : activeSessionId && !runActive && localToolsAllowed && activeSession?.task?.kind === "plan" && activeSession.task.phase === "writing" ? (
          <ExitWritingPlan key={activeSessionId} sessionId={activeSessionId} />
        ) : null}
        {pendingAsk ? (
          <AskToolCard key={pendingAsk.requestId} request={pendingAsk} queued={queuedAsks} />
        ) : null}
        <ExpertUnavailableBanner t={t} sessionId={activeSessionId} />
        {activeExpertConfirmation ? (
          <ExpertConfirmationCard
            key={activeExpertConfirmation.confirmationId}
            t={t}
            confirmation={activeExpertConfirmation}
          />
        ) : null}
        {nativeReadOnly ? (
          <div className="composer-status" role="status">
            Native Pi session is read-only: {activeSessionSummary?.readOnlyReason ?? "continuation unavailable"}.
          </div>
        ) : null}
        <ComposerStatus
          t={t}
          queuedPrompts={queuedPrompts}
          removeQueuedPrompt={removeQueuedPrompt}
          moveQueuedPrompt={moveQueuedPrompt}
          editQueuedPrompt={handleEditQueuedPrompt}
          sendQueuedNow={sendQueuedNow}
          approvalPending={approvalPending}
          droppedDirectories={droppedDirectories}
          openDroppedFolderAsProject={openDroppedFolderAsProject}
          insertDroppedDirectoryPaths={insertDroppedDirectoryPaths}
          dismissDroppedDirectories={dismissDroppedDirectories}
        />
        {variant === "docked" && activeSessionId ? (
          <SubagentStrip key={activeSessionId} sessionId={activeSessionId} />
        ) : null}
        <div
          ref={composerShellRef}
          className={`composer-shell${inputBlocked ? " is-gated" : ""}${
            dropTargetActive ? " is-drop-target" : ""
          }`}
          onDragEnter={onComposerDragEnter}
          onDragOver={onComposerDragOver}
          onDragLeave={onComposerDragLeave}
          onDrop={onComposerDrop}
        >
          {inputFocused ? (
            <ComposerAutocomplete
              anchorRef={composerShellRef}
              ac={completions.ac}
              onAccept={completions.acceptCompletion}
            />
          ) : null}
          <ComposerInput
            imagePreview={draft.imagePreview}
            inputRef={ref}
            value={value}
            placeholderText={placeholderText}
            placeholderPreviousText={composerPlaceholder.previousCompactIndex === undefined ? undefined
              : t(compactHintKeys[composerPlaceholder.previousCompactIndex], { shortcut: shortcutLabel })}
            placeholderKey={placeholderRotationKey}
            placeholderRotating={!isRunning && !revisionPlan}
            placeholderIndex={composerPlaceholder.compactIndex}
            inputBlocked={inputBlocked}
            pasting={pasting}
            enterToSend={enterToSend}
            runActive={runActive}
            composerAc={completions.ac}
            suggestion={suggestion}
            onCopy={copySelection}
            onPaste={pasteClipboardFiles}
            onAcceptCompletion={completions.acceptCompletion}
            onInsertFromMenu={localToolsAllowed && !approvalPending ? (kind, selection) => {
              inputHistory.exitBrowsing();
              completions.openCommandPicker(kind, selection);
            } : undefined}
            onSubmit={(steering) => void submitFromComposer(steering)}
            onInsertNewline={insertNewlineInEditor}
            onInput={(source, caret, composing) => {
              inputHistory.exitBrowsing();
              completions.handleInput(source, caret, composing);
            }}
            onMoveChip={(text, caret) => {
              if (composing || inputBlocked) return;
              inputHistory.exitBrowsing();
              invalidateComposerTransforms();
              applyEditorDraft(text, fileReferencesRef.current, caret);
            }}
            onHistoryNavigate={inputHistory.navigate}
            onBackspaceLeadingTaskChip={taskChip.handleBackspaceLeadingTaskChip}
            onCompositionStart={() => setComposing(true)}
            onCompositionEnd={(event) => {
              setComposing(false);
              draft.updateCursor(editorSelectionRange(event.currentTarget).start);
            }}
            // A dropped compositionend must not freeze the menu forever (#929).
            onSettledInput={() => draft.setComposing(false)}
            onFocus={() => setInputFocused(true)}
            onBlur={() => {
              setInputFocused(false);
              persistDraft();
            }}
          />
          {localToolsAllowed && (
            <ComputerUseIndicator
              sessionId={activeSessionId}
              abort={() => abort("turn", { preserveDraft: hasDraftContent })}
            />
          )}
          <ComposerToolbar
            t={t}
            mode={mode}
            planningLive={planningLive}
            providerId={provider?.id}
            modelId={modelId}
            thinkingLevel={thinkingLevel}
            composerPermissionMode={composerPermissionMode}
            plusOpen={plusOpen}
            setPlusOpen={setPlusOpen}
            activeTaskKind={taskChip.activeTaskKind}
            sessionTaskKind={sessionTaskKind}
            onToggleTaskChip={taskChip.toggleTaskChip}
            modeOpen={modeOpen}
            setModeOpen={setModeOpen}
            permissionOpen={permissionOpen}
            setPermissionOpen={setPermissionOpen}
            controlsBlocked={controlsBlocked}
            localToolsAllowed={localToolsAllowed}
            subagentToggle={subagentsEnabled === undefined ? undefined : {
              enabled: subagentsEnabled,
              saving: subagentSaving,
              toggle: toggleSubagents,
            }}
            attachmentsAllowed={attachmentsAllowed}
            workSessionId={activeSessionId}
            boundExpert={activeSession?.expert ?? null}
            allowedBaseModes={allowedBaseModes}
            projectPath={activeSession?.projectPath ?? workspacePath}
            remoteWorkspace={usesRemoteWorkspace(activeSessionSummary, activeSessionId, workspaceRemote)}
            stopAllowed={sessionAllows(capabilitySession, "canStop")}
            pasting={pasting}
            pickAndAttach={pickAndAttach}
            configureActiveSession={configureActiveSession}
            showToast={showToast}
            modelMenu={modelMenu}
            modelLabel={modelLabel}
            thinkingLabel={thinkingLabel}
            modelFastMode={sessionFastModeActive(provider, modelId, activeSession ?? draftConfiguration)}
            contextUsage={composerContextUsage ?? null}
            value={value}
            modelReady={modelReady}
            revisingPlan={Boolean(revisionPlan)}
            sendBlocked={sendBlocked || expertUnavailable}
            composerTransforms={composerTransforms}
            activeTransformKey={composerTransformController.activeTransformKey}
            undoTransform={composerTransformController.undo?.transform ?? null}
            runComposerTransform={composerTransformController.run}
            undoComposerTransform={composerTransformController.undoLast}
            runActive={runActive}
            hasDraftContent={hasDraftContent}
            abort={abort}
            runStartedAt={activeRunStartedAt}
            runTiming={activeRunTiming}
            voiceRecorder={<VoiceRecorder {...voice} remote={document.documentElement.dataset.webRemote === "true"}
              supportsImages={pointingVision} />}
            submit={submitFromComposer}
          />
        </div>
      </div>
    </div>
  );
}
