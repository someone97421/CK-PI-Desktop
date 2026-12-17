/**
 * The composer's completion list: the host's own `/` commands and `@` files
 * (`useComposerAutocomplete`) followed by the group of the plugin owning the
 * typed symbol (`composerTrigger`, `docs/plugin-plan/ui/composer/`), and
 * what accepting a row does to the draft.
 *
 * A plugin trigger only answers the user's typing: it is off while an IME
 * composes (the list freezes like the host's), while the input is blocked,
 * and whenever the draft is not the text the user last typed, so a program's
 * write never opens it. A provider that throws, rejects or takes too long
 * collapses only its own group.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from "react";
import { applyCompletion, detectTrigger, fuzzyMatchCommand, type BrowserReferenceTab, type ComposerCommand, type FuzzyMatch } from "@pi-desktop/shared";
import { useQuickPhrases, type QuickPhrase } from "../../../../lib/quick-phrases";
import {
  useComposerAutocomplete,
  type AutocompleteItem,
} from "../../../../hooks/use-composer-autocomplete";
import { slotRegistry } from "../../../../plugins/renderer-slots/registry";
import { useAppStore } from "../../../../stores/app-store";
import { useBrowserReferenceTabs } from "../../../../lib/browser-reference-client";
import { checkedBrowserReferenceMark, filterBrowserReferenceTabs } from "../browser-references";
import { createFileReference, isImageFilePath, nextChipToken } from "../editor";
import type { ComposerFileReference } from "../model";
import { placePluginMark } from "../plugins/plugin-marks";
import {
  askPluginTrigger,
  detectPluginTrigger,
  type PluginTriggerMatch,
  type PluginTriggerRow,
} from "../plugins/plugin-triggers";

export type PluginCompletionItem = {
  kind: "plugin";
  pluginId: string;
  /** The plugin's display name, the group's heading. */
  pluginName: string;
  row: PluginTriggerRow;
};

export type BrowserCompletionItem = { kind: "browser"; tab: BrowserReferenceTab };

type PhraseItem = { kind: "phrase"; phrase: QuickPhrase; match: FuzzyMatch };
export type CompletionItem = AutocompleteItem | PluginCompletionItem | BrowserCompletionItem | PhraseItem;
export type CompletionGroup = ComposerCommand["kind"] | Exclude<CompletionItem["kind"], "command">;

function groupOf(item: CompletionItem): CompletionGroup {
  return item.kind === "command" ? item.command.kind : item.kind;
}

export type CompletionController = {
  open: boolean;
  /** The host's mode, or `plugin` when only a plugin's group is listed. */
  mode: "slash" | "file" | "plugin" | null;
  items: CompletionItem[];
  groups: CompletionGroup[];
  group: CompletionGroup | null;
  selectGroup: (group: CompletionGroup | null) => void;
  directory: string | null;
  directoryLoading: boolean;
  directoryError?: string;
  /** 不传路径时返回上一级。 */
  browseDirectory: (path?: string) => void;
  hasItems: boolean;
  highlight: number;
  setHighlight: (index: number) => void;
  truncated: boolean;
  noWorkspace: boolean;
  close: () => void;
};

type PluginAnswer = { key: string; rows: PluginTriggerRow[] | null };

const NO_ITEMS: AutocompleteItem[] = [];

export function useComposerCompletions({
  value,
  cursor,
  composing,
  enabled,
  agentsEnabled = false,
  referenceSessionId,
  fileReferencesRef,
  applyEditorDraft,
  handleInput,
  invalidateComposerTransforms,
}: {
  value: string;
  cursor: number;
  composing: boolean;
  enabled: boolean;
  /** Whether the `@` menu offers subagents (Agent mode only, ADR 0346). */
  agentsEnabled?: boolean;
  referenceSessionId: string;
  fileReferencesRef: RefObject<ComposerFileReference[]>;
  applyEditorDraft: (text: string, references: ComposerFileReference[], caret: number) => void;
  handleInput: (source: string, caret: number, composing?: boolean) => string;
  invalidateComposerTransforms: () => void;
}) {
  const host = useComposerAutocomplete({ value, cursor, composing, enabled, agentsEnabled });
  const browserTabs = useBrowserReferenceTabs();
  const { triggers } = useSyncExternalStore(
    slotRegistry.subscribe,
    slotRegistry.getSnapshot,
    slotRegistry.getSnapshot,
  );
  const plugins = useAppStore((state) => state.plugins);
  const [typedValue, setTypedValue] = useState<string | null>(null);
  const [answer, setAnswer] = useState<PluginAnswer | null>(null);
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  const [highlight, setHighlight] = useState(0);
  const frozenRef = useRef<PluginTriggerMatch | null>(null);

  const liveMatch = useMemo(
    () =>
      enabled && value === typedValue
        ? detectPluginTrigger(value, cursor, new Set(triggers.map((entry) => entry.trigger)))
        : null,
    [enabled, value, typedValue, cursor, triggers],
  );
  const match = composing ? frozenRef.current : liveMatch;
  useEffect(() => {
    if (!composing) frozenRef.current = liveMatch;
  }, [composing, liveMatch]);

  const entry = match ? triggers.find((candidate) => candidate.trigger === match.trigger) : undefined;
  const tokenKey = entry && match ? `${entry.id}:${match.tokenStart}` : null;
  const requestKey = tokenKey && match ? `${tokenKey}:${match.query}` : null;
  const dismissed = tokenKey !== null && tokenKey === dismissedKey;

  useEffect(() => {
    if (dismissedKey && tokenKey !== dismissedKey) setDismissedKey(null);
  }, [tokenKey, dismissedKey]);

  useEffect(() => {
    if (!entry || !match || !requestKey || dismissed) return;
    let current = true;
    void askPluginTrigger(entry.items, match, entry.pluginId).then((rows) => {
      if (current) setAnswer({ key: requestKey, rows });
    });
    return () => {
      current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- requestKey names entry and match
  }, [requestKey, dismissed]);

  const pluginItems = useMemo<PluginCompletionItem[]>(() => {
    if (!entry || dismissed || !answer || answer.key !== requestKey) return [];
    const pluginName =
      plugins.find((plugin) => plugin.id === entry.pluginId)?.name ?? entry.pluginId;
    return (answer.rows ?? []).map((row) => ({
      kind: "plugin",
      pluginId: entry.pluginId,
      pluginName,
      row,
    }));
  }, [entry, dismissed, answer, requestKey, plugins]);

  const hostItems = host.open ? host.items : NO_ITEMS;
  const frozenBrowserItemsRef = useRef<BrowserCompletionItem[]>([]);
  const browserItems = useMemo<BrowserCompletionItem[]>(() => {
    if (composing) return frozenBrowserItemsRef.current;
    return host.open && host.mode === "file"
      ? filterBrowserReferenceTabs(browserTabs, host.query).map(tab => ({ kind: "browser", tab }))
      : [];
  }, [composing, host.open, host.mode, host.query, browserTabs]);
  useEffect(() => {
    if (!composing) frozenBrowserItemsRef.current = browserItems;
  }, [composing, browserItems]);
  const phrases = useQuickPhrases();
  const [group, selectGroup] = useState<CompletionGroup | null>(null);
  useEffect(() => { selectGroup(null); }, [host.triggerKey, host.open, referenceSessionId]);
  const allItems = useMemo<CompletionItem[]>(() => {
    if (host.directory) return hostItems;
    const rows: CompletionItem[] = [...hostItems, ...browserItems, ...pluginItems];
    if (host.allowPhrases) {
      for (const phrase of phrases) {
        const match = fuzzyMatchCommand(host.query, phrase.title);
        if (match) rows.push({ kind: "phrase", phrase, match });
      }
    }
    return rows;
  }, [hostItems, host.directory, host.allowPhrases, host.query, browserItems, pluginItems, phrases]);
  const groups = useMemo(() => {
    const available = new Set(allItems.map(groupOf));
    if (group) available.add(group);
    return [...available];
  }, [allItems, group]);
  const items = useMemo(() => group ? allItems.filter(item => groupOf(item) === group) : allItems, [allItems, group]);

  // A new query restarts keyboard navigation at the top hit.
  const itemsKey = `${host.triggerKey}:${group}:${host.query}|${requestKey}`;
  useEffect(() => {
    setHighlight(0);
  }, [itemsKey]);

  const hostClose = host.close;
  const close = useCallback(() => {
    hostClose();
    if (tokenKey) setDismissedKey(tokenKey);
  }, [hostClose, tokenKey]);

  const open = host.open || pluginItems.length > 0;
  const ac: CompletionController = {
    open,
    mode: host.mode ?? (open ? "plugin" : null),
    items,
    groups,
    group,
    selectGroup,
    directory: host.directory,
    directoryLoading: host.directoryLoading,
    directoryError: host.directoryError,
    browseDirectory(path) {
      const result = host.browseDirectory(path);
      if (!result) return;
      invalidateComposerTransforms();
      applyEditorDraft(result.value, fileReferencesRef.current, result.cursor);
    },
    hasItems: items.length > 0,
    highlight: Math.min(highlight, Math.max(0, items.length - 1)),
    setHighlight,
    truncated: host.truncated && (!group || group === "path"),
    noWorkspace: host.noWorkspace,
    close,
  };

  const acceptCompletion = (index: number) => {
    const item = items[index];
    if (!item) return;
    if (item.kind === "phrase") {
      const trigger = detectTrigger(value, cursor);
      if (trigger?.mode !== "slash") return;
      const result = applyCompletion(value, trigger, item.phrase.body);
      invalidateComposerTransforms();
      close();
      applyEditorDraft(result.value, fileReferencesRef.current, result.cursor);
      return;
    }
    if (item.kind === "browser") {
      const trigger = detectTrigger(value, cursor);
      if (!trigger || trigger.mode !== "file") return;
      try {
        const mark = checkedBrowserReferenceMark(item.tab);
        const text = value.slice(0, trigger.tokenStart) + value.slice(trigger.tokenEnd);
        const placed = placePluginMark(fileReferencesRef.current, text, mark, referenceSessionId);
        const token = placed.token ?? "";
        invalidateComposerTransforms();
        applyEditorDraft(text.slice(0, trigger.tokenStart) + token + text.slice(trigger.tokenStart),
          placed.references, trigger.tokenStart + token.length);
      } catch (error) {
        useAppStore.getState().showToast(error instanceof Error ? error.message : String(error), { variant: "error" });
      }
      return;
    }
    if (item.kind === "plugin") {
      if (!match) return;
      invalidateComposerTransforms();
      const text = value.slice(0, match.tokenStart) + value.slice(match.tokenEnd);
      const placed = placePluginMark(
        fileReferencesRef.current,
        text,
        { pluginId: item.pluginId, label: item.row.label, send: item.row.send },
        referenceSessionId,
      );
      const token = placed.token ?? "";
      applyEditorDraft(
        text.slice(0, match.tokenStart) + token + text.slice(match.tokenStart),
        placed.references,
        match.tokenStart + token.length,
      );
      return;
    }
    const result = host.accept(item);
    if (!result) return;
    invalidateComposerTransforms();
    const mention = result.mention;
    if (mention) {
      const token = nextChipToken();
      const insert = mention.kind === "skill" ? `${token} ` : token;
      applyEditorDraft(
        result.value.slice(0, result.cursor) + insert + result.value.slice(result.cursor),
        [
          ...fileReferencesRef.current,
          createFileReference(mention.id, mention.label, referenceSessionId, { kind: mention.kind, token }),
        ],
        result.cursor + insert.length,
      );
      return;
    }
    // File accept strips the @ token (empty insert) and used to store a
    // token-less chip above the textarea. Inline chips only paint when a
    // sentinel is in the draft, so Enter looked like the reference vanished.
    const acceptedFileReference = result.fileReference;
    if (!acceptedFileReference) {
      applyEditorDraft(result.value, fileReferencesRef.current, result.cursor);
      return;
    }
    const token = nextChipToken();
    const nextText =
      result.value.slice(0, result.cursor) + token + result.value.slice(result.cursor);
    applyEditorDraft(
      nextText,
      [
        ...fileReferencesRef.current,
        createFileReference(
          acceptedFileReference.path,
          acceptedFileReference.name,
          referenceSessionId,
          {
            kind: acceptedFileReference.kind === "dir" ? "directory"
              : isImageFilePath(acceptedFileReference.path) ? "image" : "file",
            token,
          },
        ),
      ],
      result.cursor + token.length,
    );
  };

  /** The draft's input handler, noting what the user typed. */
  const handleTypedInput = (source: string, caret: number, composing = false) => {
    setTypedValue(handleInput(source, caret, composing));
  };

  const openCommandPicker = (
    kind: "commands" | "skills",
    selection: { start: number; end: number },
  ) => {
    if (!enabled) return;
    invalidateComposerTransforms();
    setHighlight(0);
    selectGroup(null);
    const existing = selection.start === selection.end ? detectTrigger(value, selection.start) : null;
    if (existing?.mode === "slash" && (kind === "skills" || existing.tokenStart === 0)) {
      applyEditorDraft(value, fileReferencesRef.current, selection.start);
      host.openCommandPicker(kind, existing.tokenStart);
      return;
    }
    const start = kind === "commands" ? 0 : selection.start;
    const before = value.slice(0, start);
    const after = value.slice(start);
    const prefix = before && !/\s$/.test(before) ? " " : "";
    const suffix = after && !/^\s/.test(after) ? " " : "";
    const tokenStart = start + prefix.length;
    applyEditorDraft(`${before}${prefix}/${suffix}${after}`, fileReferencesRef.current, tokenStart + 1);
    host.openCommandPicker(kind, tokenStart);
  };

  return { ac, acceptCompletion, handleInput: handleTypedInput, openCommandPicker };
}
