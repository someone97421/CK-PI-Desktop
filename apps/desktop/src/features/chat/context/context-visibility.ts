export type RevealSnapshot = {
  fileKeys: readonly string[];
  pluginKeys: ReadonlyMap<string, readonly string[]>;
  fileRevision: string;
  hintedGroups: readonly { pluginId: string; id: string }[];
};

export const WORK_PANEL_AUTO_COLLAPSE_PANE_WIDTH = 860;
export const cardGroupKey = (pluginId: string, id: string) => JSON.stringify([pluginId, id]);

export function hasNewContext(previous: RevealSnapshot, next: RevealSnapshot): boolean {
  if (next.fileRevision !== previous.fileRevision && next.fileKeys.some(key => !previous.fileKeys.includes(key))) return true;
  return next.hintedGroups.some(({ pluginId, id }) => {
    const key = cardGroupKey(pluginId, id);
    const previousItems = previous.pluginKeys.get(key) ?? [];
    return next.pluginKeys.get(key)?.some(item => !previousItems.includes(item));
  });
}

export function shouldAutoCollapseForWorkPanel(pane: HTMLElement | null): boolean {
  const width = pane?.clientWidth ?? 0;
  return width > 0 && width < WORK_PANEL_AUTO_COLLAPSE_PANE_WIDTH;
}

export type DeferredWorkPanelCollapseOptions = {
  pane: HTMLElement | null;
  isWorkPanelOpen: () => boolean;
  onCollapse: () => void;
  requestFrame?: (cb: () => void) => number;
  cancelFrame?: (id: number) => void;
};

/**
 * Defers the narrow-pane WorkPanel width check until after React commits and
 * layout settles so `.main-pane` reports its post-open width rather than its
 * pre-open width. Aborts cleanly if cancelled or if the panel closed meanwhile.
 */
export function scheduleWorkPanelAutoCollapse({
  pane,
  isWorkPanelOpen,
  onCollapse,
  requestFrame,
  cancelFrame,
}: DeferredWorkPanelCollapseOptions): () => void {
  const raf = requestFrame ?? ((cb) => window.requestAnimationFrame(cb));
  const caf = cancelFrame ?? ((id) => window.cancelAnimationFrame(id));
  let cancelled = false;
  let innerId: number | null = null;
  const outerId = raf(() => {
    if (cancelled) return;
    innerId = raf(() => {
      if (cancelled) return;
      if (!isWorkPanelOpen()) return;
      if (shouldAutoCollapseForWorkPanel(pane)) {
        onCollapse();
      }
    });
  });
  return () => {
    cancelled = true;
    caf(outerId);
    if (innerId !== null) caf(innerId);
  };
}

/** Preserves an explicitly open card across transient WorkPanel maximize toggles. */
const maximizedOpen = new Set<string>();

export const rememberMaximizedOpen = (sessionId: string) => { maximizedOpen.add(sessionId); };

export const consumeMaximizedOpen = (sessionId: string): boolean => {
  if (!maximizedOpen.has(sessionId)) return false;
  maximizedOpen.delete(sessionId);
  return true;
};

/** A maximize-driven unmount records ownership for the moment the Work panel is
 * restored. Switching sessions or leaving chat invalidates every pending record
 * so a later return never resurrects a surface its old owner already left. */
export const forgetMaximizedOpens = () => { maximizedOpen.clear(); };

export const forgetSessionContextVisibility = (sessionId: string) => {
  maximizedOpen.delete(sessionId);
};
