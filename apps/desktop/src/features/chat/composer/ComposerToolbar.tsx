import { ModelSwitchIndicator } from "./ModelSwitchIndicator";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import type { TFunction } from "i18next";
import {
  keybindingDisplayParts,
  runElapsedMs,
  type RunTiming,
  type ExpertBaseModePolicy,
  type Mode,
  type PermissionMode,
  type SessionExpertBinding,
  type ShortcutPlatform,
  type SessionThinkingLevel,
  type PluginComposerTransformMeta,
} from "@pi-desktop/shared";
import { type AppState, useAppStore } from "../../../stores/app-store";
import { ComposerModePicker } from "./ComposerModePicker";
import { ComposerPlusMenu } from "./ComposerPlusMenu";
import { ComposerExpertPicker } from "../../experts/ComposerExpertPicker";
import { modeErrorMessage } from "../../modes/mode-run-model";
import { ComposerPermissionPicker } from "./ComposerPermissionPicker";
import { ComposerRemoteOptions } from "./ComposerRemoteOptions";
import { ComposerBrowseTarget } from "./ComposerBrowseTarget";
import { ContextUsageInspector } from "../../../components/ContextUsageInspector";
import { composerContextUsage, resolveContextCapacity } from "../../../lib/context-usage";
import { ComposerControlSlots } from "./ComposerControlSlots";
import { TooltipButton } from "../../../components/ui";
import {
  IconArrowUp,
  IconNetwork,
  IconSparkles,
  IconStop,
  IconUndo2,
} from "../../../components/icons";
import { isSubagentRunning } from "../../../lib/subagent-live";
import type { ComposerTaskKind } from "./task-chip";
import { ComposerModelPicker } from "./ComposerModelPicker";
import type { useComposerModelMenu } from "./hooks/useComposerModelMenu";
import { useLiveSubagentsPassive, useLiveSubagentsStore } from "../subagents/live-subagents-store";

type ModelMenuController = ReturnType<typeof useComposerModelMenu>;
type ContextUsage = Parameters<typeof ContextUsageInspector>[0];

function ToolbarScroll({ children }: { children: ReactNode }) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const viewport = viewportRef.current!;
    const track = trackRef.current!;
    const updateEdges = () => {
      const max = viewport.scrollWidth - viewport.clientWidth;
      viewport.toggleAttribute("data-more-left", viewport.scrollLeft > 0.5);
      viewport.toggleAttribute("data-more-right", max - viewport.scrollLeft > 0.5);
    };
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      const before = viewport.scrollLeft;
      const unit = event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? viewport.clientWidth : 1;
      viewport.scrollLeft += event.deltaY * unit;
      if (viewport.scrollLeft !== before) event.preventDefault();
    };
    const observer = new ResizeObserver(updateEdges);
    observer.observe(viewport);
    observer.observe(track);
    updateEdges();
    viewport.addEventListener("scroll", updateEdges);
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      observer.disconnect();
      viewport.removeEventListener("scroll", updateEdges);
      viewport.removeEventListener("wheel", onWheel);
    };
  }, []);

  return (
    <div className="composer-toolbar-rail">
      <div className="composer-toolbar-scroll" ref={viewportRef}>
        <div className="composer-toolbar-track" ref={trackRef}>{children}</div>
      </div>
    </div>
  );
}

export type ComposerToolbarProps = {
  t: TFunction;
  mode: Mode;
  planningLive: boolean;
  providerId?: string;
  modelId?: string;
  thinkingLevel: SessionThinkingLevel;
  composerPermissionMode: Exclude<PermissionMode, "inherit">;
  plusOpen: boolean;
  setPlusOpen: Dispatch<SetStateAction<boolean>>;
  activeTaskKind: ComposerTaskKind | null;
  sessionTaskKind?: ComposerTaskKind | null;
  onToggleTaskChip: (taskKind: ComposerTaskKind) => void;
  modeOpen: boolean;
  setModeOpen: Dispatch<SetStateAction<boolean>>;
  permissionOpen: boolean;
  setPermissionOpen: Dispatch<SetStateAction<boolean>>;
  controlsBlocked: boolean;
  localToolsAllowed?: boolean;
  subagentToggle?: { enabled: boolean; saving: boolean; toggle: () => Promise<void> };
  attachmentsAllowed?: boolean;
  workSessionId?: string;
  stopAllowed?: boolean;
  pasting: boolean;
  pickAndAttach: () => Promise<void>;
  configureActiveSession: AppState["configureActiveSession"];
  showToast: AppState["showToast"];
  modelMenu: ModelMenuController;
  modelLabel: string;
  thinkingLabel: string;
  /** The selected model asks for OpenAI's priority tier (ADR 0334). */
  modelFastMode?: boolean;
  contextUsage: ContextUsage | null;
  value: string;
  modelReady: boolean;
  revisingPlan?: boolean;
  sendBlocked: boolean;
  composerTransforms: PluginComposerTransformMeta[];
  activeTransformKey: string | null;
  undoTransform: PluginComposerTransformMeta | null;
  runComposerTransform: (transform: PluginComposerTransformMeta) => Promise<void>;
  undoComposerTransform: () => void;
  runActive: boolean;
  hasDraftContent: boolean;
  abort: AppState["abort"];
  voiceRecorder: React.ReactNode;
  submit: () => Promise<void>;
  boundExpert?: SessionExpertBinding | null;
  allowedBaseModes?: ExpertBaseModePolicy | null;
  projectPath?: string | null;
  remoteWorkspace?: boolean;
  /** 当前运行轮的开始时间（epoch 毫秒）；未知时胶囊自行以挂载时刻兜底。 */
  runStartedAt?: number;
  runTiming?: RunTiming;
};

function formatRunElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** 运行中的终止键：宽胶囊，左侧终止图标，右侧本轮运行时长。 */
function StopRunPill({
  t,
  abort,
  startedAt,
  timing,
}: {
  t: TFunction;
  abort: () => void;
  startedAt?: number;
  timing?: RunTiming;
}) {
  const [now, setNow] = useState(() => Date.now());
  const fallbackRef = useRef(startedAt ?? Date.now());
  useEffect(() => {
    fallbackRef.current = startedAt ?? Date.now();
  }, [startedAt]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const anchor = startedAt ?? fallbackRef.current;
  return (
    <TooltipButton
      type="button"
      className="stop-btn stop-btn-pill"
      tooltip={t("chat.stopGenerating")}
      ariaLabel={t("chat.stopGenerating")}
      onClick={() => void abort()}
    >
      <IconStop size={14} />
      <span className="stop-btn-elapsed" aria-hidden="true">
        {formatRunElapsed(timing ? runElapsedMs(timing, now) : now - anchor)}
      </span>
    </TooltipButton>
  );
};

/** Composer controls: mode, permission, model, plugin actions, and send/stop. */
export function ComposerToolbar({
  t,
  mode,
  planningLive,
  providerId,
  modelId,
  thinkingLevel,
  composerPermissionMode,
  plusOpen,
  setPlusOpen,
  activeTaskKind,
  sessionTaskKind,
  onToggleTaskChip,
  modeOpen,
  setModeOpen,
  permissionOpen,
  setPermissionOpen,
  controlsBlocked,
  localToolsAllowed = true,
  subagentToggle,
  attachmentsAllowed = true,
  workSessionId,
  stopAllowed = true,
  pasting,
  pickAndAttach,
  configureActiveSession,
  showToast,
  modelMenu,
  modelLabel,
  thinkingLabel,
  modelFastMode = false,
  contextUsage,
  value,
  modelReady,
  revisingPlan,
  sendBlocked,
  composerTransforms,
  activeTransformKey,
  undoTransform,
  runComposerTransform,
  undoComposerTransform,
  runActive,
  hasDraftContent,
  abort,
  voiceRecorder,
  submit,
  boundExpert,
  allowedBaseModes,
  projectPath,
  remoteWorkspace,
  runStartedAt,
  runTiming,
}: ComposerToolbarProps) {
  const platform = (window.piDesktop?.platform ?? "darwin") as ShortcutPlatform;
  const steeringShortcut = keybindingDisplayParts("Alt+Enter", platform).join("+");
  const webRemote = document.documentElement.dataset.webRemote === "true";
  const selectMode = async (next: Mode) => {
    try {
      await configureActiveSession({ mode: next, providerId, modelId, thinkingLevel });
    } catch (error) {
      showToast(modeErrorMessage(t, error), { variant: "error" });
    }
  };
  const selectPermission = async (candidate: Exclude<PermissionMode, "inherit">) => {
    try {
      await configureActiveSession({ mode, providerId, modelId, thinkingLevel, permissionMode: candidate });
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
    }
  };
  const live = useAppStore(state => state.liveContextWindows);
  const capped = useAppStore(state => resolveContextCapacity(providerId, modelId, state.providerModels, state.providers, live)?.capped ?? false);
  const strategy = useAppStore(state => state.settings?.contextStrategy);
  const commit = useAppStore(state => state.setModelContextPercent);
  const controls = (
    <ToolbarScroll>
      <div className="composer-left">
        <ComposerPlusMenu
          t={t}
          open={plusOpen}
          setOpen={setPlusOpen}
          controlsBlocked={controlsBlocked && !revisingPlan}
          attachmentsAllowed={attachmentsAllowed}
          pasting={pasting}
          runActive={runActive}
          sessionId={workSessionId}
          projectPath={projectPath}
          remoteWorkspace={remoteWorkspace}
          activeTaskKind={activeTaskKind}
          sessionTaskKind={sessionTaskKind}
          onCloseOtherMenus={() => {
            modelMenu.setOpen(false);
            setModeOpen(false);
            setPermissionOpen(false);
          }}
          onUploadFiles={pickAndAttach}
          onToggleTaskChip={onToggleTaskChip}
        />
        {webRemote ? (
          <ComposerRemoteOptions
            t={t}
            open={modeOpen}
            onToggle={() => {
              modelMenu.setOpen(false);
              setModeOpen((open) => !open);
            }}
            onClose={() => setModeOpen(false)}
            blocked={controlsBlocked}
            mode={mode}
            permission={composerPermissionMode}
            onMode={async (next) => {
              setModeOpen(false);
              await selectMode(next);
            }}
            onPermission={async (next) => {
              setModeOpen(false);
              await selectPermission(next);
            }}
          />
        ) : (
          <>
            <ComposerModePicker
              t={t}
              mode={mode}
              planningLive={planningLive}
              open={modeOpen}
              setOpen={setModeOpen}
              controlsBlocked={controlsBlocked || runActive}
              allowedBaseModes={allowedBaseModes}
              onCloseOtherMenus={() => {
                modelMenu.setOpen(false);
                setPlusOpen(false);
                setPermissionOpen(false);
              }}
              onSelect={selectMode}
            />
            <ComposerPermissionPicker
              t={t}
              mode={mode}
              composerPermissionMode={composerPermissionMode}
              permissionOpen={permissionOpen}
              setPermissionOpen={setPermissionOpen}
              controlsBlocked={controlsBlocked}
              onCloseOtherMenus={() => {
                modelMenu.setOpen(false);
                setPlusOpen(false);
                setModeOpen(false);
              }}
              onSelect={selectPermission}
            />
        <ComposerExpertPicker
          t={t}
          sessionId={workSessionId}
          boundExpert={boundExpert}
          projectPath={projectPath}
          remoteWorkspace={remoteWorkspace}
          controlsBlocked={controlsBlocked}
        />
          </>
        )}
        {webRemote && localToolsAllowed && !/^(remote|native-pi):/.test(workSessionId ?? "") && (
          <ComposerBrowseTarget
            key={workSessionId}
            sessionId={workSessionId ?? null}
            blocked={controlsBlocked || runActive}
            showToast={showToast}
          />
        )}
        {subagentToggle ? (
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square composer-subagent-toggle"
            tooltip={t(subagentToggle.enabled ? "chat.subagentsEnabledHint" : "chat.subagentsDisabledHint")}
            ariaLabel={t("chat.sessionSubagents")}
            aria-pressed={subagentToggle.enabled}
            disabled={controlsBlocked || subagentToggle.saving}
            onClick={() => void subagentToggle.toggle()}
          >
            <IconNetwork size={15} aria-hidden="true" />
          </TooltipButton>
        ) : null}
        {localToolsAllowed ? <ComposerControlSlots side="left" /> : null}
      </div>

      <div className="composer-right">
        {localToolsAllowed ? <ComposerControlSlots side="right" /> : null}
        {contextUsage ? <ContextUsageInspector {...contextUsage} /> : null}
        <ModelSwitchIndicator sessionId={workSessionId} />
        <ComposerModelPicker
          contextScrub={{ capped, strategy, live, commit, used: contextUsage ? composerContextUsage(contextUsage).usedTokens : 0 }}
          t={t}
          controller={modelMenu}
          modelLabel={modelLabel}
          thinkingLabel={thinkingLabel}
          fastMode={modelFastMode}
          thinkingLevel={thinkingLevel}
          selectedProviderId={providerId}
          selectedModelId={modelId}
          controlsBlocked={controlsBlocked}
          onCloseOtherMenus={() => {
            setPlusOpen(false);
            setPermissionOpen(false);
            setModeOpen(false);
          }}
          onOpenModelSettings={() => useAppStore.getState().setSettingsTab("agent")}
        />
        {composerTransforms.map((transform) => {
          const key = `${transform.pluginId}/${transform.id}`;
          const isActive = activeTransformKey === key;
          return (
          <TooltipButton
            key={key}
            type="button"
            className={`icon-btn icon-btn-square composer-plugin-transform-btn${isActive ? " is-loading" : ""}`}
            tooltip={transform.title}
            ariaLabel={transform.title}
            aria-busy={isActive}
            disabled={
              !value.trim() ||
              value.trim().startsWith("/") ||
              controlsBlocked ||
              sendBlocked ||
              pasting ||
              activeTransformKey !== null
            }
            onClick={() => void runComposerTransform(transform)}
          >
            {isActive ? <span className="tool-spinner" aria-hidden="true" /> : <IconSparkles size={15} aria-hidden="true" />}
          </TooltipButton>
          );
        })}
        {undoTransform ? (
          <TooltipButton
            type="button"
            className="icon-btn icon-btn-square composer-plugin-transform-undo"
            tooltip={undoTransform.undoTitle}
            ariaLabel={undoTransform.undoTitle}
            disabled={controlsBlocked}
            onClick={undoComposerTransform}
          >
            <IconUndo2 size={15} aria-hidden="true" />
          </TooltipButton>
        ) : null}
      </div>
    </ToolbarScroll>
  );

  return (
    <div className="composer-toolbar composer-toolbar-chat">
      {controls}
      <div className="composer-toolbar-actions">
        <StopAllButton t={t} sessionId={workSessionId} stopAllowed={stopAllowed} abort={abort} showToast={showToast} />
        {runActive && (
          <StopRunPill t={t} abort={() => {
            if (stopAllowed) void abort("turn", { preserveDraft: hasDraftContent }).catch((error) => {
              showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
            });
          }} startedAt={runStartedAt} timing={runTiming} />
        )}
        {voiceRecorder}
        {runActive && !hasDraftContent ? null : revisingPlan ? (
          <TooltipButton
            type="button"
            className="btn btn-primary composer-plan-revision"
            tooltip={t("plan.sendRevision")}
            ariaLabel={t("plan.sendRevision")}
            data-testid="send-plan-revision"
            disabled={!hasDraftContent || sendBlocked || !modelReady}
            onClick={() => void submit()}
          >
            <span>{t("plan.sendRevision")}</span>
            <IconArrowUp size={16} aria-hidden="true" />
          </TooltipButton>
        ) : (
          <TooltipButton
            type="button"
            className="send-btn"
            ariaLabel={modelReady ? t("chat.send") : t("settings.addProvider")}
            tooltip={
              runActive
                ? t("chat.sendWhileRunning", { shortcut: steeringShortcut })
                : modelReady
                  ? t("chat.send")
                  : t("settings.addProvider")
            }
            disabled={
              !hasDraftContent ||
              sendBlocked ||
              (!modelReady && !value.trim().startsWith("/"))
            }
            onClick={() => void submit()}
          >
            <IconArrowUp size={15} />
          </TooltipButton>
        )}
      </div>
    </div>
  );

}

function StopAllButton({
  t,
  sessionId,
  stopAllowed,
  abort,
  showToast,
}: {
  t: TFunction;
  sessionId?: string;
  stopAllowed?: boolean;
  abort: AppState["abort"];
  showToast: AppState["showToast"];
}) {
  const liveSubagents = useLiveSubagentsPassive(sessionId);
  const runningSubagents = liveSubagents.filter(isSubagentRunning).length;
  const runningBash = useLiveSubagentsStore((state) =>
    sessionId ? (state.runningBashBySession[sessionId] ?? 0) : 0,
  );
  const backgroundCount = runningSubagents + runningBash;
  if (backgroundCount === 0) return null;

  return (
    <TooltipButton
      type="button"
      className="composer-stop-all-btn"
      tooltip={t("chat.stopAllTooltip")}
      ariaLabel={t("chat.stopAll")}
      disabled={!stopAllowed}
      onClick={() =>
        void abort("all").catch((error) => {
          showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
        })
      }
    >
      <IconStop size={12} aria-hidden="true" />
      <span>{t("chat.stopAll")}</span>
    </TooltipButton>
  );
}
