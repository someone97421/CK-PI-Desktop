import { useShallow } from "zustand/react/shallow";
import { isRemoteSession } from "../lib/remote-session-safety";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  applyCompletion,
  compareMatches,
  detectTrigger,
  fileReferenceLabel,
  formatCommandInsert,
  formatFileInsert,
  fuzzyMatchCommand,
  fuzzyMatchPath,
  removeCompletionToken,
  selectBestMatches,
  type ComposerCommand,
  type ComposerTrigger,
  type FsIndexEntry,
  type FuzzyMatch,
} from "@pi-desktop/shared";
import { api } from "../lib/api";
import {
  commandsForSession,
  fetchComposerCommands,
  prewarmComposerCommands,
  readComposerCommandsCache,
} from "../lib/composer-command-source";
import { useAppStore } from "../stores/app-store";
import { useExpertsStore } from "../features/experts/experts-store";
import type { AppState } from "../stores/app-state";

function composerCommandScope(state: AppState) {
  return state.activeSessionId
    ? { sessionId: state.activeSessionId }
    : state.workspace?.path
      ? {}
      : { temporaryWorkspacePath: state.draftTemporaryWorkspacePath };
}

/**
 * Composer autocomplete state machine (D123–D125): trigger detection over
 * draft+cursor, lazily fetched command/file sources, local fuzzy filtering
 * (with a main-process search past a truncated file index, D669), and
 * insert-on-accept. IME freezing and key routing live in the Composer;
 * this hook only refuses to update while `composing` is true.
 */

const MAX_FILE_ITEMS = 50;
const SOURCE_TTL_MS = 10_000;
/** Typing pause before a query searches past a truncated file index. */
const FILE_SEARCH_DEBOUNCE_MS = 150;

export type AutocompleteAgent = { name: string; description: string };

export type AutocompleteItem =
  | { kind: "command"; command: ComposerCommand; match: FuzzyMatch }
  | { kind: "agent"; agent: AutocompleteAgent; match: FuzzyMatch }
  | { kind: "path"; entry: FsIndexEntry; match: FuzzyMatch; directoryAction?: "select" | "select-or-browse" };

/**
 * Module-level TTL cache so re-triggering stays IPC-free. The `/` command
 * source itself lives in `lib/composer-command-source`, because the launch
 * pre-warm (#1543) must seed it before this hook mounts.
 */
let filesCache: {
  key: string;
  at: number;
  entries: FsIndexEntry[];
  truncated: boolean;
} | null = null;

/** The delegation catalog `Task` offers, for the `@` menu's Agents group (ADR 0346). */
let agentsCache: { key: string; at: number; agents: AutocompleteAgent[] } | null = null;

const COMMAND_GROUP_ORDER = {
  task: 0,
  builtin: 1,
  template: 2,
  plugin: 3,
  extension: 4,
  mcp: 5,
  skill: 6,
} as const;

function isInlineTaskSlashCommand(command: ComposerCommand): boolean {
  return command.id === "builtin.task.plan" || command.id === "builtin.task.goal";
}

function commandSortGroup(command: ComposerCommand): number {
  return isInlineTaskSlashCommand(command)
    ? COMMAND_GROUP_ORDER.task
    : COMMAND_GROUP_ORDER[command.kind];
}

function filterCommands(
  commands: ComposerCommand[],
  query: string,
  filter: "all" | "commands" | "skills" = "all",
): AutocompleteItem[] {
  const matched: Array<{
    command: ComposerCommand;
    match: FuzzyMatch;
    sortText: string;
    order: number;
  }> = [];
  for (const [i, command] of commands.entries()) {
    if (filter === "skills" && command.kind !== "skill" && !isInlineTaskSlashCommand(command)) continue;
    if (filter === "commands" && command.kind === "skill") continue;
    const byName = fuzzyMatchCommand(query, command.name);
    if (byName) {
      matched.push({ command, match: byName, sortText: command.name, order: i });
      continue;
    }
    // Title/description hits keep the row findable, without name highlights.
    const byTitle =
      fuzzyMatchCommand(query, command.title) ??
      (command.description
        ? fuzzyMatchCommand(query, command.description)
        : null);
    if (byTitle) {
      matched.push({
        command,
        match: { score: Math.max(0, byTitle.score - 20), ranges: [] },
        sortText: command.name,
        order: i,
      });
    }
  }
  const hasQuery = query.trim().length > 0;
  matched.sort((a, b) => {
    const groupDelta = commandSortGroup(a.command) - commandSortGroup(b.command);
    if (groupDelta !== 0) return groupDelta;
    // Preserve curated registry order for Tasks & Builtin commands on bare `/`.
    if (!hasQuery && a.command.kind === "builtin" && b.command.kind === "builtin") {
      return a.order - b.order;
    }
    return compareMatches(
      { score: a.match.score, text: a.sortText },
      { score: b.match.score, text: b.sortText },
    );
  });
  return matched.map(({ command, match }) => ({ kind: "command", command, match }));
}

/**
 * Agents matching the `@` query, by name or description. A root entry of the
 * same name hides its agent: send-time resolution gives that token to the
 * file, so the menu must not offer a delegation it would not perform.
 */
function filterAgents(
  agents: readonly AutocompleteAgent[],
  query: string,
  entries: readonly FsIndexEntry[],
): AutocompleteItem[] {
  const shadowed = new Set(entries.map((entry) => entry.path));
  const matched: Array<{ agent: AutocompleteAgent; match: FuzzyMatch }> = [];
  for (const agent of agents) {
    if (shadowed.has(agent.name)) continue;
    const byName = fuzzyMatchCommand(query, agent.name);
    const byDescription = byName ? null : fuzzyMatchCommand(query, agent.description);
    const match = byName ?? (byDescription ? { score: Math.max(0, byDescription.score - 20), ranges: [] } : null);
    if (match) matched.push({ agent, match });
  }
  matched.sort((a, b) =>
    compareMatches(
      { score: a.match.score, text: a.agent.name },
      { score: b.match.score, text: b.agent.name },
    ),
  );
  return matched.map(({ agent, match }) => ({ kind: "agent", agent, match }));
}

function filterFiles(entries: FsIndexEntry[], query: string, local: boolean): AutocompleteItem[] {
  let current: FsIndexEntry | undefined;
  const matched: Array<{ entry: FsIndexEntry; match: FuzzyMatch }> = [];
  // Rows found by the main-process search may repeat index entries.
  const seen = new Set<string>();
  for (const entry of entries) {
    if (local && entry.kind === "dir" && query === `${entry.path}/`) {
      current = entry;
      continue;
    }
    const match = fuzzyMatchPath(query, entry.path, entry.kind);
    if (!match || seen.has(entry.path)) continue;
    seen.add(entry.path);
    matched.push({ entry, match });
  }
  // The index can hold thousands of entries while the menu shows at most
  // MAX_FILE_ITEMS, so only the bounded top slice is ever ordered.
  const rows = selectBestMatches(matched, current ? MAX_FILE_ITEMS - 1 : MAX_FILE_ITEMS, ({ entry, match }) => ({
    score: match.score,
    text: entry.path,
  })).map<AutocompleteItem>(({ entry, match }) => ({
    kind: "path", entry, match,
    directoryAction: local && entry.kind === "dir" ? "select-or-browse" : undefined,
  }));
  if (current) rows.push({ kind: "path", entry: current, match: { score: 0, ranges: [] }, directoryAction: "select" });
  return rows;
}

/**
 * Result of resolving one typed "/name" at send time.
 *
 * `unavailable` is the branch that keeps a failed source read from looking like
 * "no such command": the composer can only guess whether `/compact` is a
 * builtin it must not send to the model, so it refuses the submission instead
 * of degrading a control command into prompt text (issue #795).
 */
export type ComposerCommandResolution =
  | { status: "resolved"; command: ComposerCommand }
  | { status: "unknown" }
  | { status: "unavailable"; error: Error };

function commandContext(state: ReturnType<typeof useAppStore.getState>) {
  const session = state.sessions.find(row => row.id === state.activeSessionId);
  const binding = session ? session.remoteWorkspace : state.workspace?.remote;
  const path = session ? session.projectPath : state.workspace?.path;
  const remote = Boolean(binding || path?.startsWith("remote-project:"));
  const sessionId = isRemoteSession(session) ? undefined : state.activeSessionId || undefined;
  const temporaryWorkspacePath = session || state.workspace?.path ? undefined : state.draftTemporaryWorkspacePath;
  const key = JSON.stringify([state.activeProjectPath, temporaryWorkspacePath, state.workspace?.path, state.activeSessionId, path, binding?.hostKey, binding?.path]);
  return { key, sessionId, remote, temporaryWorkspacePath };
}

/**
 * Mode the composer is currently composing for. A mode's private skills are
 * part of the `/` source (issue #2544 §3), so the resolver must ask for the same
 * mode the menu showed; reading it here keeps both paths on one identity.
 */
function activeSessionMode(state: ReturnType<typeof useAppStore.getState>): string {
  const sessionMode = state.sessions.find((session) => session.id === state.activeSessionId)?.mode;
  if (typeof sessionMode === "string" && sessionMode) return sessionMode;
  const draft = useExpertsStore.getState().draft;
  if (draft.selectedExpert) return draft.baseMode;
  const draftMode = (state.draftConfiguration as { mode?: unknown } | null)?.mode;
  if (typeof draftMode === "string" && draftMode) return draftMode;
  const defaultMode = (state.settings as { defaultMode?: unknown } | undefined)?.defaultMode;
  return typeof defaultMode === "string" && defaultMode ? defaultMode : "agent";
}
/**
 * Resolve a typed "/name" against the merged command and skill list at send
 * time (builtin/plugin dispatch and skill validation); templates, non-command
 * names, and unknown names stay on the prompt path. Reuses the menu's TTL cache
 * when warm, so a warm cache keeps resolving through a source blip.
 */

export async function resolveComposerCommand(
  name: string,
): Promise<ComposerCommandResolution> {
  const state = useAppStore.getState();
  const target = commandContext(state);
  const mode = activeSessionMode(state);
  let commands: ComposerCommand[];
  try {
    commands = await fetchComposerCommands(target.key, mode, target);
    const current = useAppStore.getState();
    if (commandContext(current).key !== target.key || activeSessionMode(current) !== mode) {
      throw new Error("Composer target changed");
    }
  } catch (error) {
    return { status: "unavailable", error: error instanceof Error ? error : new Error(String(error)) };
  }
  const command = commandsForSession(commands, target).find((c) => c.name === name);
  return command ? { status: "resolved", command } : { status: "unknown" };
}

export function useComposerAutocomplete({
  value,
  cursor,
  composing,
  enabled,
  agentsEnabled = false,
  agentMode = "agent",
}: {
  value: string;
  cursor: number;
  composing: boolean;
  enabled: boolean;
  agentMode?: string;
  agentsEnabled?: boolean;
}) {
  const sessionId = useAppStore((s) => s.activeSessionId);
  const target = useAppStore(useShallow(commandContext));
  const { key: commandKey, remote: remoteSession } = target;
  const workspaceKey = commandKey;
  const settingsOpen = useAppStore((state) => state.page === "settings");
  const commandScope = JSON.stringify([workspaceKey, agentMode, target.sessionId]);
  const hasWorkspace = useAppStore((s) => Boolean(
    s.activeSessionId || s.workspace?.path || s.draftTemporaryWorkspacePath,
  ));
  const scope = useAppStore(useShallow(composerCommandScope));
  const ready = useAppStore((s) => s.ready);
  const sourceKey = JSON.stringify([commandKey, agentMode]);
  const [commandRows, setCommandRows] = useState<{ key: string; rows: ComposerCommand[] } | null>(null);
  const commands = commandRows?.key === sourceKey ? commandRows.rows : null;
  const fileScope = JSON.stringify([workspaceKey, sessionId, remoteSession]);
  const [index, setFiles] = useState<{
    scope: string;
    entries: FsIndexEntry[];
    truncated: boolean;
  } | null>(null);
  const files = index?.scope === fileScope ? index : null;
  const [found, setFound] = useState<{
    scope: string;
    entries: FsIndexEntry[];
    truncated: boolean;
  } | null>(null);
  const [agents, setAgents] = useState<AutocompleteAgent[] | null>(null);
  const [browse, setBrowse] = useState<{ key: string; path: string } | null>(null);
  const [listing, setListing] = useState<{
    key: string;
    entries: FsIndexEntry[];
    error?: string;
  } | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const frozenRef = useRef<ComposerTrigger | null>(null);
  const [commandFilter, setCommandFilter] = useState<{
    kind: "commands" | "skills";
    tokenStart: number;
  } | null>(null);

  const liveTrigger = useMemo(
    () => (enabled ? detectTrigger(value, cursor) : null),
    [enabled, value, cursor],
  );
  // During IME composition the menu freezes: no opening, closing, or
  // re-filtering until compositionend re-evaluates (D125).
  const trigger = composing ? frozenRef.current : liveTrigger;
  useEffect(() => {
    if (!composing) frozenRef.current = liveTrigger;
  }, [composing, liveTrigger]);

  const triggerKey = trigger ? `${trigger.mode}:${trigger.tokenStart}` : null;
  const dismissed = triggerKey !== null && triggerKey === dismissedKey;
  const browseKey = `${workspaceKey}:${triggerKey}`;
  const directory = trigger?.mode === "file" && !dismissed && browse?.key === browseKey &&
    trigger.query.startsWith(`${browse.path}/`) ? browse.path : null;
  const listingKey = directory ? `${browseKey}:${directory}` : null;
  const currentListing = listing?.key === listingKey ? listing : null;

  useEffect(() => {
    if (!directory || !listingKey) {
      setBrowse(null);
      setListing(null);
      return;
    }
    let cancelled = false;
    void api.fsList(directory, scope).then(({ entries }) => {
      if (!cancelled) setListing({
        key: listingKey,
        entries: entries.map(({ name, kind }) => ({ path: name, kind })),
      });
    }).catch((error: unknown) => {
      if (!cancelled) setListing({ key: listingKey, entries: [], error: String(error) });
    });
    return () => { cancelled = true; };
  }, [directory, listingKey, scope]);

  // Escape-dismissal clears once the trigger token goes away.
  useEffect(() => {
    if (dismissedKey && triggerKey !== dismissedKey) setDismissedKey(null);
  }, [triggerKey, dismissedKey]);

  useEffect(() => {
    if (commandFilter && (trigger?.mode !== "slash" || trigger.tokenStart !== commandFilter.tokenStart)) {
      setCommandFilter(null);
    }
  }, [trigger, commandFilter]);

  // 文件缓存按会话或草稿目录隔离，与宿主解析文件根的作用域一致。
  useEffect(() => {
    if (!trigger || dismissed || (remoteSession && settingsOpen)) {
      if (remoteSession) setCommandRows(null);
      return;
    }
    const now = Date.now();
    if (trigger.mode === "slash") {
      const setCommands = (rows: ComposerCommand[]) => setCommandRows({ key: sourceKey, rows });
      const cached = remoteSession ? null : readComposerCommandsCache(commandKey, now, agentMode, target.sessionId);
      if (cached) {
        setCommands(cached);
        return;
      }
      let cancelled = false;
      void fetchComposerCommands(commandKey, agentMode, target)
        .then((commands) => {
          if (!cancelled) setCommands(commands);
        })
        .catch(() => {
          if (!cancelled) setCommands([]);
        });
      return () => {
        cancelled = true;
      };
    }
    if (!hasWorkspace) {
      setFiles({ scope: fileScope, entries: [], truncated: false });
      return;
    }
    if (
      filesCache &&
      filesCache.key === fileScope &&
      now - filesCache.at < SOURCE_TTL_MS
    ) {
      setFiles({ scope: fileScope, entries: filesCache.entries, truncated: filesCache.truncated });
      return;
    }
    let cancelled = false;
    void api
      .fsIndex(scope)
      .then((res) => {
        if (cancelled) return;
        filesCache = {
          key: fileScope,
          at: Date.now(),
          entries: res.entries,
          truncated: res.truncated,
        };
        if (!cancelled) setFiles({ scope: fileScope, entries: res.entries, truncated: res.truncated });
      })
      .catch(() => {
        if (!cancelled) setFiles({ scope: fileScope, entries: [], truncated: false });
      });
    return () => {
      cancelled = true;
    };
  }, [trigger?.mode, dismissed, workspaceKey, hasWorkspace, sessionId, agentMode, commandKey, sourceKey, target, scope, remoteSession, settingsOpen, fileScope]);

  // The Agents group reads the same catalog `Task` is built from. A failed
  // read leaves the group empty; the file rows still answer.
  const wantAgents = agentsEnabled && trigger?.mode === "file" && !dismissed;
  useEffect(() => {
    if (!wantAgents) return;
    if (
      agentsCache &&
      agentsCache.key === commandScope &&
      Date.now() - agentsCache.at < SOURCE_TTL_MS
    ) {
      setAgents(agentsCache.agents);
      return;
    }
    let cancelled = false;
    void api
      .subagentCatalog({ mode: agentMode, sessionId })
      .then((catalog) => {
        const next = catalog.subagents.map(({ name, description }) => ({ name, description }));
        agentsCache = { key: commandScope, at: Date.now(), agents: next };
        if (!cancelled) setAgents(next);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [wantAgents, commandScope, agentMode, sessionId]);

  // A truncated index keeps only the shallowest entries, so a deep file of a
  // large tree matches nothing in it. Once typing pauses, the query also
  // searches the main process's full listing (D669); the answer belongs to
  // this `@` token and its rows merge with the index's.
  const fileQuery =
    trigger?.mode === "file" && !dismissed && !directory && files?.truncated ? trigger.query : "";
  // 结果归属于本次查询文本；改写查询后旧结果不再参与过滤或截断判断。
  const searchScope = `${commandKey}\n${workspaceKey}\n${triggerKey ?? ""}\n${fileQuery}`;
  useEffect(() => {
    if (!fileQuery) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      void api
        .fsSearch(scope, fileQuery)
        .then((res) => {
          if (!cancelled) setFound({ scope: searchScope, ...res });
        })
        .catch(() => {
          // The index's rows still answer; the truncation note stays.
          if (!cancelled) setFound({ scope: searchScope, entries: [], truncated: true });
        });
    }, FILE_SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [fileQuery, searchScope, scope]);
  // A later `@` at the same offset is a new token and must not inherit rows.
  useEffect(() => {
    if (!triggerKey) setFound(null);
  }, [triggerKey]);
  // A bare `@` lists the index alone; searched rows belong to a typed query.
  const foundHere = fileQuery !== "" && found?.scope === searchScope ? found : null;
  const fileTruncated =
    (files?.truncated ?? false) && (!fileQuery || !foundHere || foundHere.truncated);

  // Warm the `/` source once bootstrap settles, so the first slash of a session
  // does not wait for a cold host round trip (#1543). Waiting for `ready` keeps
  // the pre-warm off the pre-hydration empty workspace key, which would spend a
  // full host assembly and then be discarded.
  useEffect(() => {
    if (!enabled || !ready || settingsOpen) return;
    return prewarmComposerCommands(commandKey, agentMode, target);
  }, [enabled, ready, settingsOpen, commandKey, agentMode, target]);

  const items = useMemo<AutocompleteItem[]>(() => {
    if (!trigger || dismissed) return [];
    if (trigger.mode === "slash") {
      const filter = commandFilter?.tokenStart === trigger.tokenStart
        ? commandFilter.kind
        : trigger.tokenStart > 0 ? "skills" : "all";
      return commands
        ? filterCommands(commandsForSession(commands, { remote: remoteSession }), trigger.query, filter)
        : [];
    }
    if (!files) return [];
    if (directory) {
      const query = trigger.query.slice(directory.length + 1);
      const children = currentListing?.entries ?? [];
      // 目录内展示所有匹配的直接子项，不受全局模糊搜索前 50 条的限制。
      return children.flatMap((entry): AutocompleteItem[] => {
        const match = fuzzyMatchPath(query, entry.path, entry.kind);
        return match ? [{ kind: "path", entry: { ...entry, path: `${directory}/${entry.path}` }, match }] : [];
      });
    }
    const agentItems =
      agentsEnabled && agents ? filterAgents(agents, trigger.query, files.entries) : [];
    return [
      ...agentItems,
      ...filterFiles(
        foundHere ? [...foundHere.entries, ...files.entries] : files.entries,
        trigger.query,
        !remoteSession,
      ),
    ];
  }, [trigger, dismissed, commands, remoteSession, files, foundHere, agentsEnabled, agents, commandFilter, directory, currentListing]);

  const sourceReady =
    !!trigger &&
    (trigger.mode === "slash" ? commands !== null : files !== null);
  const open = !!trigger && !dismissed && sourceReady;

  const close = useCallback(() => {
    if (triggerKey) setDismissedKey(triggerKey);
    setCommandFilter(null);
  }, [triggerKey]);

  const accept = useCallback(
    (
      item: AutocompleteItem,
    ):
      | {
          value: string;
          cursor: number;
          fileReference?: { path: string; name: string; kind: FsIndexEntry["kind"] };
          directoryPath?: string;
          mention?: { kind: "agent" | "skill"; id: string; label: string };
          taskChip?: "plan" | "goal";
        }
      | null => {
      if (!trigger) return null;
      if (item.kind === "agent") {
        return {
          ...applyCompletion(value, trigger, ""),
          mention: { kind: "agent", id: item.agent.name, label: item.agent.name },
        };
      }
      if (item.kind === "command" && isInlineTaskSlashCommand(item.command)) {
        // Strip the full matched `/plan` or `/goal` token (including mid-token
        // tail when completing `/pl|an`) while keeping surrounding text intact.
        // A mid-sentence accept also consumes one trailing space so the
        // original single separator between the surrounding words survives.
        return {
          ...removeCompletionToken(value, trigger, true),
          taskChip: item.command.id === "builtin.task.goal" ? "goal" : "plan",
        };
      }
      if (item.kind === "path" && item.directoryAction) {
        return { ...applyCompletion(value, trigger, ""), directoryPath: item.entry.path };
      }
      if (item.kind === "path") {
        return {
          ...applyCompletion(value, trigger, ""),
          fileReference: {
            path: item.entry.kind === "dir" ? `./${item.entry.path}` : item.entry.path,
            kind: item.entry.kind,
            name: fileReferenceLabel(item.entry.path),
          },
        };
      }
      let replacement = trigger;
      if (commandFilter?.tokenStart === trigger.tokenStart) {
        let tokenEnd = trigger.tokenEnd;
        while (tokenEnd < value.length && !/\s/.test(value[tokenEnd])) tokenEnd += 1;
        replacement = { ...trigger, tokenEnd };
      }
      if (item.command.kind === "skill" && item.command.skillId) {
        const { skillId, title } = item.command;
        return {
          ...applyCompletion(value, replacement, ""),
          mention: { kind: "skill", id: skillId, label: title || skillId },
        };
      }
      return applyCompletion(value, replacement, formatCommandInsert(item.command.name));
    },
    [trigger, value, commandFilter],
  );

  const openCommandPicker = (kind: "commands" | "skills", tokenStart: number) => {
    setDismissedKey(null);
    setCommandFilter({ kind, tokenStart });
  };

  const browseDirectory = (path = directory?.split("/").slice(0, -1).join("/")) => {
    if (trigger?.mode !== "file") return;
    setBrowse(path ? { key: browseKey, path } : null);
    return applyCompletion(value, trigger, path ? formatFileInsert(path, "dir") : "@");
  };

  return {
    fileScope,
    fileWorkspaceScope: scope,
    open,
    mode: open && trigger ? trigger.mode : null,
    query: open && trigger ? trigger.query : "",
    items: open ? items : [],
    triggerKey,
    allowPhrases: open && trigger?.mode === "slash" && commandFilter?.kind !== "skills",
    directory,
    directoryLoading: !!directory && !currentListing,
    directoryError: currentListing?.error,
    browseDirectory,
    truncated: open && trigger?.mode === "file" && !directory ? fileTruncated : false,
    noWorkspace: open && trigger?.mode === "file" && !hasWorkspace,
    close,
    accept,
    openCommandPicker,
  };
}
