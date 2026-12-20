import { useMemo } from "react";
import type { SessionSummary } from "@pi-desktop/shared";
import { projectSessionCollaborationSidebarRows } from "../../lib/session-collaboration-sidebar";
import { getVisibleRecentSessions } from "../../lib/sidebar-recent-sessions";
import { useSidebarCollaborations } from "./useSidebarCollaborations";

type Entry = { key: string; meta: { collapsed?: boolean }; sessions: SessionSummary[] };

type SidebarFamilyPagesInput<T extends Entry> = {
  recent: SessionSummary[];
  entries: T[];
  pins: ReadonlySet<string>;
  collapsed: Record<string, boolean>;
  limits: Record<string, number>;
  initialLimit: number;
  limit: number;
  recentCollapsed: boolean;
  showRecent: boolean;
  showProjects: boolean;
};

export function useSidebarFamilyPages<T extends Entry>({
  recent, entries, pins, collapsed, limits, initialLimit, limit, recentCollapsed,
  showRecent, showProjects,
}: SidebarFamilyPagesInput<T>) {
  const projects = useMemo(() => !showProjects ? [] : entries.map(entry => ({
    entry,
    collapsedProject: entry.meta.collapsed ?? collapsed[entry.key] ?? false,
    candidates: entry.sessions.filter(session => !pins.has(session.id)),
  })), [entries, pins, collapsed, showProjects]);
  const hideRecent = !showRecent || recentCollapsed;
  const collaboration = useSidebarCollaborations(hideRecent ? null : recent, showProjects ? projects : null);
  const recentPage = useMemo(() => hideRecent
    ? { visibleSessions: [] as ReturnType<typeof projectSessionCollaborationSidebarRows>, nextPageCount: 0 }
    : getVisibleRecentSessions(projectSessionCollaborationSidebarRows(recent, collaboration), limit),
    [recent, collaboration, limit, hideRecent]);
  const projectPages = useMemo(() => projects.map(({ entry, collapsedProject, candidates }) => {
    const families = projectSessionCollaborationSidebarRows(candidates, collaboration);
    const visibleSessions = families.slice(0, limits[entry.key] ?? initialLimit);
    return { entry, collapsedProject, visibleSessions, hiddenCount: families.length - visibleSessions.length };
  }), [projects, collaboration, limits, initialLimit]);
  return { collaboration, visibleRecentSessions: recentPage.visibleSessions, recentNextPageCount: recentPage.nextPageCount, projectPages };
}
