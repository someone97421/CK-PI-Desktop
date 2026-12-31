import { removeSideChatsForSessions, sideChatSessionIds, sideChatWorkPanelTab } from "../../lib/side-chat";
import type { WorkPanelTab } from "../../lib/work-panel-tabs";
import { forgetTranscriptReadingState } from "../../lib/transcript-reading-position";
import { forgetCachedContext } from "../../features/chat/context/context-cache";
import { forgetSessionContextVisibility } from "../../features/chat/context/context-visibility";
import i18n from "i18next";
import type { ProjectWorkspace } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { projectKeyOf, sessionProjectKey } from "../../lib/project-identity";
import { useExpertsStore } from "../../features/experts/experts-store";
import {
  rememberProject,
  renameRecentProject,
  setProjectPinned,
} from "../../lib/recent-projects";
import {
  activateFallbackOrClear,
  clearRecentProjectPaths,
  closeDeletedProjectPaths,
  collectDeletedProjectKeys,
} from "./project-delete";
import {
  clearSessionPanes,
  releaseSessionPane,
} from "../../lib/session-panes";
import {
  clearSessionAsks,
  dropSessionAskDrafts,
} from "../../lib/pending-asks";
import {
  clearSessionPermissions,
} from "../../lib/pending-permissions";
import {
  projectIsArchived,
  projectIsCollapsed,
  projectIsPinned,
  sessionIsPinned,
  sortProjects,
  sortSessions,
  normalizeProjectName,
  type ProjectMeta,
} from "../../lib/sidebar-preferences";
import {
  normalizeProjectPath,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import { activeUnsentDraftSession, carryUnsentDraftSession } from "../runtime/unsent-draft-carry";
import { scheduleHomeDraftAdopt, temporaryDraftKey } from "../../lib/composer-draft-cache";
import type { StoreAccess } from "./types";
import { createSessionArchiveActions } from "./session-archive";

export type ProjectSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  withProjectDisplayName: (
    workspace: ProjectWorkspace,
    projectMeta: Record<string, ProjectMeta>,
  ) => ProjectWorkspace;
  promoteProjectPath: (paths: string[], path: string) => string[];
  removeProjectPath: (paths: string[], path: string) => string[];
  upsertWorkspace: (
    projects: ProjectWorkspace[],
    workspace: ProjectWorkspace,
  ) => ProjectWorkspace[];
  persistCurrentSidebar: (getState: () => AppState) => void;
};

/**
 * Create one logical project group from already-resolved folders and activate
 * its primary root. The Create project dialog reaches this through a local
 * folder pick and through a git checkout, so both sources share one project
 * semantic and one activation path.
 */
async function createNamedProjectGroup(
  {
    get,
    set,
    runtime,
  }: Pick<ProjectSliceDependencies, "get" | "set" | "runtime">,
  {
    name,
    folders,
    primaryPath,
  }: { name: string; folders: string[]; primaryPath?: string },
): Promise<void> {
  const normalizedName = name.trim();
  if (!normalizedName) {
    throw new Error(i18n.t("errors.projectNameLength"));
  }
  const uniqueFolders = folders.filter(
    (path, index, all) =>
      Boolean(normalizeProjectPath(path)) &&
      all.findIndex(
        (candidate) => normalizeProjectPath(candidate) === normalizeProjectPath(path),
      ) === index,
  );
  if (uniqueFolders.length === 0) {
    throw new Error(i18n.t("project.createFolderRequired"));
  }
  const normalizedPrimary = normalizeProjectPath(primaryPath ?? uniqueFolders[0]);
  const primary =
    uniqueFolders.find((path) => normalizeProjectPath(path) === normalizedPrimary) ??
    uniqueFolders[0];
  const orderedFolders = [
    primary,
    ...uniqueFolders.filter(
      (path) => normalizeProjectPath(path) !== normalizeProjectPath(primary),
    ),
  ];
  const intent = runtime.beginNavigationIntent();
  const created = await api.createProjectGroup(normalizedName, orderedFolders);
  if (!runtime.navigationIntentIsCurrent(intent)) return;
  const groupKey = created.group.projectKey ?? created.group.primaryPath;
  const workspace = await get().activateProject(groupKey, {
    navigationIntent: intent,
  });
  if (!workspace || !runtime.navigationIntentIsCurrent(intent)) return;
  // Keep the existing renderer-local metadata in sync so the sidebar can
  // render the group name immediately; the host group is authoritative on
  // the next archive refresh and for agent context.
  get().renameProject(groupKey, normalizedName);
  const onboarding = await api.getOnboarding();
  if (!runtime.navigationIntentIsCurrent(intent)) return;
  set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, onboarding, page: "chat" });
}

/**
 * Purge renderer-local state for one session whose durable row is already gone
 * (deleted directly, or removed together with its project). This never talks to
 * the host: records and transcripts are deleted before it runs.
 */
function clearLocalSessionState(
  {
    get,
    set,
    runtime,
    withoutRecordKey,
  }: Pick<
    ProjectSliceDependencies,
    "get" | "set" | "runtime" | "withoutRecordKey"
  >,
  id: string,
): void {
  forgetTranscriptReadingState(id);
  forgetCachedContext(id);
  forgetSessionContextVisibility(id);
  runtime.pendingSessionConfigurations.delete(id);
  runtime.sessionPreviews.forget(id);
  runtime.sessionTranscriptCache.delete(id);
  runtime.sessionHistoryCache.delete(id);
  runtime.liveSessionTranscripts.delete(id);
  if (get().activeSessionId === id) get().resetWorkPanelContext();
  useExpertsStore.getState().pruneSession(id);
  set((state) => {
    const sessionMeta = { ...state.sessionMeta };
    delete sessionMeta[id];
    const sessions = state.sessions.filter((session) => session.id !== id);
    const runningSessions = { ...state.runningSessions };
    delete runningSessions[id];
    const agentStatuses = { ...state.agentStatuses };
    delete agentStatuses[id];
    const sessionOutcomes = { ...state.sessionOutcomes };
    delete sessionOutcomes[id];
    const queuedPrompts = withoutRecordKey(state.queuedPrompts, id);
    const workPanelContexts = withoutRecordKey(state.workPanelContexts, id);
    const pendingPermissions = clearSessionPermissions(
      state.pendingPermissions,
      id,
    );
    const pendingAsks = clearSessionAsks(state.pendingAsks, id);
    const askDrafts = dropSessionAskDrafts(state.askDrafts, state.pendingAsks, id);
    const latestTurnResults = withoutRecordKey(state.latestTurnResults, id);
    const planningStates = withoutRecordKey(state.planningStates, id);
    const pendingPlans = withoutRecordKey(state.pendingPlans, id);
    const planCheckpoints = withoutRecordKey(state.planCheckpoints, id);
    const sessionCompactions = withoutRecordKey(state.sessionCompactions, id);
    const sessionHistory = withoutRecordKey(state.sessionHistory, id);
    const retainedNav = state.navStack.filter(
      (entry) => entry.sessionId !== id,
    );
    const navStack =
      retainedNav.length > 0 ? retainedNav : [{ page: "chat" as const }];
    return {
      ...releaseSessionPane(state, id),
      sessionMeta,
      sessions,
      runningSessions,
      agentStatuses,
      sessionOutcomes,
      queuedPrompts,
      workPanelContexts,
      fileManagerTabReceipts: withoutRecordKey(state.fileManagerTabReceipts, id),
      activeSessionId:
        state.activeSessionId === id ? undefined : state.activeSessionId,
      selectingSessionId:
        state.selectingSessionId === id ? undefined : state.selectingSessionId,
      messages: state.activeSessionId === id ? [] : state.messages,
      isRunning: state.activeSessionId === id ? false : state.isRunning,
      pendingPermissions,
      pendingAsks,
      askDrafts,
      latestTurnResults,
      planningStates,
      pendingPlans,
      planCheckpoints,
      sessionCompactions,
      sessionHistory,
      navStack,
      navIndex: Math.min(state.navIndex, navStack.length - 1),
    };
  });
}

export function createProjectSlice({
  get,
  set,
  runtime,
  withoutRecordKey,
  withProjectDisplayName,
  promoteProjectPath,
  removeProjectPath,
  upsertWorkspace,
  persistCurrentSidebar,
}: ProjectSliceDependencies): Pick<
  AppState,
  | "activateProject"
  | "refreshProject"
  | "openProjectPath"
  | "switchProjectPath"
  | "closeProjectPath"
  | "closeProject"
  | "cloneProject"
  | "openProject"
  | "closeProjectDialog"
  | "createProjectFromFolders"
  | "createProjectFromRemote"
  | "createProjectFromGit"
  | "clearProject"
  | "deleteProject"
  | "toggleSessionPinned"
  | "toggleSessionArchived"
  | "archiveSession"
  | "restoreSession"
  | "scanSessionAutoArchive"
  | "renameSession"
  | "moveSessionProject"
  | "deleteSession"
  | "forgetDeletedSession"
  | "setSessionSort"
  | "setSessionArchiveVisibility"
  | "setSessionView"
  | "setShowArchived"
  | "archiveProject"
  | "toggleProjectPinned"
  | "renameProject"
  | "applyProjectEdit"
  | "toggleProjectArchived"
  | "restoreProject"
  | "restoreProjects"
  | "setProjectCollapsed"
  | "toggleProjectCollapsed"
  | "setProjectSort"
  | "reorderProjects"
  | "getVisibleSessions"
  | "getSortedProjects"
> {
  return {
    activateProject: async (path, opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const preserveConversation = runtime.isSessionSelectionForIntent(intent);
      const requestedPath = path.trim();
      if (!requestedPath) return null;
      const result = await api.setProject(requestedPath);
      if (!runtime.navigationIntentIsCurrent(intent)) return null;
      const workspace = result.workspace
        ? withProjectDisplayName(result.workspace, get().projectMeta)
        : null;
      if (!workspace?.path) return null;
      const projectKey = projectKeyOf(workspace);
      const switchesVisibleProject =
        normalizeProjectPath(get().activeProjectPath) !==
        normalizeProjectPath(projectKey);
      // 同目录的独立项目各自保留草稿，其他目录仍沿用原有的新任务转交逻辑。
      const carried =
        switchesVisibleProject &&
        !preserveConversation &&
        !workspace.remote &&
        normalizeProjectPath(get().workspace?.path) !== normalizeProjectPath(workspace.path) &&
        opts?.carryUnsentDraft !== false &&
        (await carryUnsentDraftSession({ get, set, runtime }, projectKey));
      if (!runtime.navigationIntentIsCurrent(intent)) return null;
      if (switchesVisibleProject && !preserveConversation) {
        get().resetWorkPanelContext();
        const experts = useExpertsStore.getState();
        experts.setDraftExpert(null);
        experts.setDraftScope({ kind: "project", projectPath: projectKey });
      }

      set((state) => {
        const openProjectPaths = promoteProjectPath(
          state.openProjectPaths,
          projectKey,
        );
        const openProjects = upsertWorkspace(state.openProjects, workspace);
        return {
          workspace,
          activeProjectPath: projectKey,
          openProjectPaths,
          openProjects,
          page: "chat" as const,
          ...(switchesVisibleProject && !preserveConversation && !carried
            ? {
                ...clearSessionPanes(),
                activeSessionId: undefined,
                messages: [],
                isRunning: false,
              }
            : {}),
        };
      });
      rememberProject({
        ...(workspace.remote ? { remote: workspace.remote } : {}),
        path: projectKey,
        directory: workspace.projectKey ? workspace.path : undefined,
        name: workspace.name || workspace.path,
        branch: workspace.branch,
      });
      if (projectIsArchived(projectKey, get().projectMeta)) {
        get().restoreProject(projectKey);
      } else {
        persistCurrentSidebar(get);
      }
      return workspace;
    },

    refreshProject: async (path) => {
      const requestedKey = normalizeProjectPath(path);
      if (!requestedKey) return null;

      const result = await api.getProject();
      const workspace = result.workspace
        ? withProjectDisplayName(result.workspace, get().projectMeta)
        : null;
      if (
        !workspace?.path ||
        normalizeProjectPath(projectKeyOf(workspace)) !== requestedKey
      ) {
        return null;
      }

      let applied = false;
      set((state) => {
        if (normalizeProjectPath(state.activeProjectPath) !== requestedKey) {
          return state;
        }
        applied = true;
        return {
          workspace,
          openProjects: upsertWorkspace(state.openProjects, workspace),
        };
      });
      return applied ? workspace : null;
    },

    openProjectPath: async (path) => get().activateProject(path),
    switchProjectPath: async (path) => get().activateProject(path),

    closeProjectPath: async (path) => {
      const intent = runtime.beginNavigationIntent();
      const key = normalizeProjectPath(path);
      if (!key) return;
      const state = get();
      const isActive = normalizeProjectPath(state.activeProjectPath) === key;
      const nextPaths = removeProjectPath(state.openProjectPaths, path);
      if (isActive) {
        await activateFallbackOrClear({ get, runtime }, nextPaths, intent);
        if (!runtime.navigationIntentIsCurrent(intent)) return;
      }
      set((current) => ({
        openProjectPaths: removeProjectPath(current.openProjectPaths, path),
        openProjects: current.openProjects.filter(
          (project) => normalizeProjectPath(projectKeyOf(project)) !== key,
        ),
      }));
      persistCurrentSidebar(get);
    },
    closeProject: async (path) => get().closeProjectPath(path),

    cloneProject: async (url) => {
      const intent = runtime.beginNavigationIntent();
      const result = await api.cloneProject(url);
      if (!runtime.navigationIntentIsCurrent(intent)) return null;
      if (result.canceled || !result.workspace?.path) return null;
      return get().activateProject(projectKeyOf(result.workspace), {
        navigationIntent: intent,
      });
    },

    openProject: async (options) => {
      set({ createProjectDialogOpen: true, createProjectDialogRemoteHostKey: options?.remoteHostKey });
    },
    closeProjectDialog: () => {
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined });
    },
    createProjectFromFolders: async ({ name, folders, primaryPath }) =>
      createNamedProjectGroup(
        { get, set, runtime },
        { name, folders, primaryPath },
      ),
    createProjectFromRemote: async ({ name, hostKey, path }) => {
      const normalizedName = normalizeProjectName(name);
      if (!normalizedName) throw new Error(i18n.t("errors.projectNameLength"));
      const intent = runtime.beginNavigationIntent();
      const { group } = await api.createRemoteProjectGroup(normalizedName, hostKey, path);
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      const workspace = await get().activateProject(group.primaryPath, { navigationIntent: intent });
      if (!workspace || !runtime.navigationIntentIsCurrent(intent)) return;
      get().renameProject(group.primaryPath, normalizedName);
      const onboarding = await api.getOnboarding();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, onboarding, page: "chat" });
    },
    createProjectFromGit: async ({ name, url, parentPath }) => {
      // Clone first, then create the project through the same group path, so a
      // checkout and a folder pick produce identical project semantics.
      const checkout = await api.cloneProjectInto(url, parentPath);
      await createNamedProjectGroup(
        { get, set, runtime },
        { name, folders: [checkout.path], primaryPath: checkout.path },
      );
    },

    clearProject: async (opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const preserveConversation = runtime.isSessionSelectionForIntent(intent);
      await api.clearProject();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      // 转交输入和模型选择，原空会话留在项目中，临时目录仍可在首发前选择。
      const source = !preserveConversation && opts?.carryUnsentDraft !== false
        ? activeUnsentDraftSession({ get, runtime }) : undefined;
      const draftId = source?.projectPath ? crypto.randomUUID() : null;
      const configuration = source && draftId ? {
        mode: source.mode, permissionMode: source.permissionMode, fastMode: source.fastMode,
        providerId: source.providerId, modelId: source.modelId, thinkingLevel: source.thinkingLevel,
      } : null;
      if (draftId && source) scheduleHomeDraftAdopt(temporaryDraftKey(draftId), source.id);
      if (!preserveConversation) {
        get().resetWorkPanelContext();
        const experts = useExpertsStore.getState();
        experts.setDraftExpert(null);
        experts.setDraftScope({ kind: "temporary" });
      }
      set({
        workspace: null,
        activeProjectPath: undefined,
        ...(preserveConversation || (source && !source.projectPath)
          ? {}
          : {
              ...clearSessionPanes(),
              activeSessionId: undefined,
              messages: [],
              isRunning: false,
            }),
        ...(draftId ? {
          draftSessionId: draftId,
          draftSessionKind: "temporary" as const,
          draftTemporaryWorkspacePath: null,
          draftConfiguration: configuration,
          lastTemporaryDraftId: draftId,
          temporaryDrafts: {
            ...get().temporaryDrafts,
            [draftId]: { workspacePath: null, configuration },
          },
        } : {}),
      });
      persistCurrentSidebar(get);
      const onboarding = await api.getOnboarding();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      set({ onboarding });
    },

    deleteProject: async (path, options) => {
      if (!normalizeProjectPath(path)) return;
      const result = await api.removeProject(path, options);
      const deletedKeys = collectDeletedProjectKeys(result.removedPaths);
      const deletedSet = new Set(deletedKeys);
      const removedSessionIds = get()
        .sessions.filter((session) => deletedSet.has(normalizeProjectPath(sessionProjectKey(session)) ?? ""))
        .map((session) => session.id);
      for (const id of removedSessionIds) {
        clearLocalSessionState({ get, set, runtime, withoutRecordKey }, id);
      }
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        const projectCollapsed = { ...state.projectCollapsed };
        for (const deletedKey of deletedKeys) {
          delete projectMeta[deletedKey];
          delete projectCollapsed[deletedKey];
        }
        return { projectMeta, projectCollapsed };
      });
      clearRecentProjectPaths(deletedKeys);
      await closeDeletedProjectPaths({ get, set, runtime }, deletedKeys);
      persistCurrentSidebar(get);
      await get().refreshSessions();
    },

    toggleSessionPinned: (id) => {
      if (!id) return;
      set((state) => {
        const pinned = !sessionIsPinned(id, state.sessionMeta);
        const sessionMeta = {
          ...state.sessionMeta,
          [id]: { ...(state.sessionMeta[id] || {}), pinned },
        };
        const sessions = state.sessions.map((session) =>
          session.id === id ? { ...session, pinned } : session,
        );
        return { sessionMeta, sessions };
      });
      persistCurrentSidebar(get);
    },

    ...createSessionArchiveActions({ get, set }, persistCurrentSidebar),

    renameSession: async (id, title) => {
      if (!id) return;
      const nextTitle = title.trim();
      if (!nextTitle) throw new Error(i18n.t("errors.sessionTitleEmpty"));
      const result = await api.renameSession(id, nextTitle);
      if (!result.ok) throw new Error(i18n.t("errors.sessionNotFound"));
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === id ? { ...session, title: nextTitle } : session,
        ),
      }));
      persistCurrentSidebar(get);
    },

    moveSessionProject: async (id, projectPath) => {
      const destinationKey = normalizeProjectPath(projectPath);
      const state = get();
      const session = state.sessions.find((item) => item.id === id);
      if (!id || !session || !destinationKey) return false;
      if (state.runningSessions[id]) return false;
      if (normalizeProjectPath(sessionProjectKey(session)) === destinationKey) return true;
      if (
        !state.openProjectPaths.some(
          (path) => normalizeProjectPath(path) === destinationKey,
        )
      ) {
        return false;
      }
      const intent = state.activeSessionId === id && !state.selectingSessionId
        ? runtime.beginNavigationIntent() : undefined;
      const result = await api.moveSessionProject(id, projectPath);
      set((current) => ({
        sessions: current.sessions.map((item) =>
          item.id === id ? { ...item, ...result.session, projectKey: result.session.projectKey } : item,
        ),
      }));
      if (intent !== undefined && runtime.navigationIntentIsCurrent(intent) && get().activeSessionId === id) {
        await get().selectSession(id, { navigationIntent: intent, record: false });
      }
      return true;
    },

    deleteSession: async (id) => {
      if (!id) return;
      await api.deleteSession(id);
      get().forgetDeletedSession(id);
      persistCurrentSidebar(get);
      await get().refreshSessions();
    },

    forgetDeletedSession: (id) => {
      void api.pluginViewClose("pi.browser", "browser", { sessionId: id })
        .catch((error) => get().showToast(String(error), { variant: "error" }));
      clearLocalSessionState(
        { get, set, runtime, withoutRecordKey },
        id,
      );
      // A side chat is renderer-owned state spanning two sessions: deleting either
      // the child or the parent releases it, together with every side chat opened
      // from it. The child session itself is deleted through its own sidebar row,
      // so this only drops the panel projection (D-LOCAL-message-quotes).
      set((state) => {
        const sideChats = removeSideChatsForSessions(state.sideChats, [id]);
        if (sideChats === state.sideChats) return {};
        const released = sideChatSessionIds(state.sideChats).filter(
          (sessionId) => !sideChats[sessionId],
        );
        const sideChatTranscripts = { ...state.sideChatTranscripts };
        for (const sessionId of released) delete sideChatTranscripts[sessionId];
        // A released side chat's tab outlives its session in every panel context
        // that still lists it, and a dead tab would offer a live composer for a
        // deleted session, so the tabs are stripped with the registration.
        const releasedTabIds = new Set(
          released.map((sessionId) => sideChatWorkPanelTab(sessionId).id),
        );
        const stripTabs = (tabs: WorkPanelTab[]) =>
          tabs.filter((tab) => !releasedTabIds.has(tab.id));
        const workPanelTabs = stripTabs(state.workPanelTabs);
        const activeTabReleased = Boolean(
          state.activeWorkPanelTabId &&
            releasedTabIds.has(state.activeWorkPanelTabId),
        );
        const workPanelContexts = Object.fromEntries(
          Object.entries(state.workPanelContexts).map(
            ([contextSessionId, context]) => {
              const tabs = stripTabs(context.tabs);
              if (tabs.length === context.tabs.length) {
                return [contextSessionId, context];
              }
              const activeTabId =
                context.activeTabId && releasedTabIds.has(context.activeTabId)
                  ? tabs.at(-1)?.id ?? null
                  : context.activeTabId;
              return [
                contextSessionId,
                { ...context, tabs, activeTabId, open: activeTabId ? context.open : false },
              ];
            },
          ),
        );
        return {
          sideChats,
          sideChatTranscripts,
          workPanelTabs,
          workPanelContexts,
          activeWorkPanelTabId: activeTabReleased
            ? workPanelTabs.at(-1)?.id ?? null
            : state.activeWorkPanelTabId,
          workPanelOpen:
            activeTabReleased && workPanelTabs.length === 0
              ? false
              : state.workPanelOpen,
        };
      });
    },

    setSessionSort: (sort) => {
      set((state) => ({
        sessionView: { ...state.sessionView, sort, sortBy: sort },
      }));
      persistCurrentSidebar(get);
    },

    setSessionArchiveVisibility: (show) => {
      set((state) => ({
        sessionView: { ...state.sessionView, archived: show, showArchived: show },
      }));
      persistCurrentSidebar(get);
    },

    setSessionView: (view) => {
      if (typeof view === "boolean") {
        get().setSessionArchiveVisibility(view);
        return;
      }
      if (view.sort || view.sortBy) {
        get().setSessionSort(view.sort ?? view.sortBy ?? get().sessionView.sort);
      }
      if (view.archived !== undefined || view.showArchived !== undefined) {
        get().setSessionArchiveVisibility(
          view.archived ?? view.showArchived ?? false,
        );
      }
    },

    setShowArchived: (show) => {
      get().setSessionArchiveVisibility(show);
    },

    archiveProject: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), archived: true },
        },
      }));
      persistCurrentSidebar(get);
    },

    toggleProjectPinned: (path, requestedPinned) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const pinned = requestedPinned ?? !projectIsPinned(key, state.projectMeta);
        return {
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), pinned },
          },
        };
      });
      try {
        setProjectPinned(path, projectIsPinned(key, get().projectMeta));
      } catch {
        // The durable recent-project index is optional in restricted contexts.
      }
      persistCurrentSidebar(get);
    },

    applyProjectEdit: (previous, updated) => {
      const oldKey = previous.projectKey ?? previous.primaryPath;
      const key = updated.projectKey ?? updated.primaryPath;
      if (previous.primaryPath !== updated.primaryPath) {
        const old = normalizeProjectPath(oldKey)!;
        const next = normalizeProjectPath(key)!;
        const matches = (value?: string | null) => normalizeProjectPath(value) === old;
        const workspace = { path: updated.primaryPath, projectKey: updated.projectKey, name: updated.name };
        set((state) => {
          const projectMeta = { ...state.projectMeta };
          const projectCollapsed = { ...state.projectCollapsed };
          if (old !== next) {
            projectMeta[next] = { ...projectMeta[old], ...projectMeta[next] };
            delete projectMeta[old];
            delete projectCollapsed[old];
            if (projectMeta[next].collapsed) projectCollapsed[next] = true;
          }
          const open = state.openProjectPaths.some(matches);
          return {
            projectMeta, projectCollapsed,
            openProjectPaths: [...new Set(state.openProjectPaths.map((path) => matches(path) ? key : path))],
            openProjects: open ? upsertWorkspace(state.openProjects.filter((p) => !matches(projectKeyOf(p))), workspace) : state.openProjects,
            ...(matches(state.activeProjectPath) ? { workspace, activeProjectPath: key } : {}),
            // 共享主目录时，宿主已将原项目的会话绑定到独立身份。
            sessions: updated.projectKey ? state.sessions.map((session) => matches(sessionProjectKey(session))
              ? { ...session, projectPath: updated.primaryPath, projectKey: updated.projectKey } : session) : state.sessions,
          };
        });
        if (old !== next) clearRecentProjectPaths([old]);
        if (get().openProjectPaths.includes(key)) {
          rememberProject({ path: key, name: updated.name, directory: updated.primaryPath });
        }
        void get().refreshSessions();
      }
      get().renameProject(key, updated.name);
    },

    renameProject: (path, name) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      const normalizedName = normalizeProjectName(name);
      if (!normalizedName) {
        throw new Error(i18n.t("errors.projectNameLength"));
      }
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), name: normalizedName },
        },
        openProjects: state.openProjects.map((project) =>
          normalizeProjectPath(projectKeyOf(project)) === key
            ? { ...project, name: normalizedName }
            : project,
        ),
        workspace:
          state.workspace && normalizeProjectPath(projectKeyOf(state.workspace)) === key
            ? { ...state.workspace, name: normalizedName }
            : state.workspace,
      }));
      try {
        renameRecentProject(path, normalizedName);
      } catch {
        // Recent projects are a best-effort renderer cache.
      }
      persistCurrentSidebar(get);
    },

    toggleProjectArchived: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const archived = !projectIsArchived(key, state.projectMeta);
        return {
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), archived },
          },
        };
      });
      persistCurrentSidebar(get);
    },

    restoreProject: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), archived: false },
        },
      }));
      persistCurrentSidebar(get);
    },

    restoreProjects: (paths) => {
      const keys = new Set<string>();
      for (const path of paths) {
        const key = normalizeProjectPath(path);
        if (key) keys.add(key);
      }
      const archivedKeys = [...keys].filter((key) =>
        projectIsArchived(key, get().projectMeta),
      );
      if (archivedKeys.length === 0) return;
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        for (const key of archivedKeys) {
          projectMeta[key] = { ...(projectMeta[key] || {}), archived: false };
        }
        return { projectMeta };
      });
      persistCurrentSidebar(get);
    },

    setProjectCollapsed: (path, collapsed) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const next = collapsed ?? !projectIsCollapsed(key, state.projectMeta);
        return {
          projectCollapsed: { ...state.projectCollapsed, [key]: next },
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), collapsed: next },
          },
        };
      });
      persistCurrentSidebar(get);
    },

    toggleProjectCollapsed: (path) => get().setProjectCollapsed(path),

    setProjectSort: (sort) => {
      set({ projectSort: sort });
      persistCurrentSidebar(get);
    },

    reorderProjects: (paths) => {
      const orderedKeys: string[] = [];
      const seen = new Set<string>();
      for (const path of paths) {
        const key = normalizeProjectPath(path);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        orderedKeys.push(key);
      }
      if (orderedKeys.length < 2) return;
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        orderedKeys.forEach((key, index) => {
          projectMeta[key] = { ...(projectMeta[key] || {}), order: index };
        });
        return { projectMeta, projectSort: "manual" };
      });
      persistCurrentSidebar(get);
    },

    getVisibleSessions: (options) => {
      const state = get();
      const includeArchived = options?.includeArchived ?? state.sessionView.archived;
      const scoped =
        options && "projectPath" in options
          ? state.sessions.filter((session) =>
              sessionMatchesProject(session, options.projectPath),
            )
          : state.sessions;
      return sortSessions(
        scoped,
        state.sessionMeta,
        state.sessionView.sort,
        includeArchived,
      );
    },

    getSortedProjects: () => {
      const state = get();
      const projects = state.openProjects.filter(
        (project) => !projectIsArchived(projectKeyOf(project), state.projectMeta),
      );
      return sortProjects(projects, state.projectMeta, state.projectSort);
    },
  };
}
