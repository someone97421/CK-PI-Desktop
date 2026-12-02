import { useMemo } from "react";
import type { SessionSummary } from "@pi-desktop/shared";
import { projectSessionCollaborationSidebarRows } from "../../lib/session-collaboration-sidebar";
import { useSidebarCollaborations } from "./useSidebarCollaborations";

type Entry = { key: string; meta: { collapsed?: boolean }; sessions: SessionSummary[] };

export function useSidebarFamilyPages<T extends Entry>(
  temporary: SessionSummary[], entries: T[], pins: ReadonlySet<string>,
  collapsed: Record<string, boolean>, limits: Record<string, number>, initialLimit: number,
) {
  const projects = useMemo(() => entries.map(entry => ({
    entry,
    collapsedProject: entry.meta.collapsed ?? collapsed[entry.key] ?? false,
    candidates: entry.sessions.filter(session => !pins.has(session.id)),
  })), [entries, pins, collapsed]);
  const collaboration = useSidebarCollaborations(temporary, projects);
  const visibleTemporarySessions = useMemo(() => projectSessionCollaborationSidebarRows(temporary, collaboration), [temporary, collaboration]);
  const projectPages = useMemo(() => projects.map(({ entry, collapsedProject, candidates }) => {
    const families = projectSessionCollaborationSidebarRows(candidates, collaboration);
    const visibleSessions = families.slice(0, limits[entry.key] ?? initialLimit);
    return { entry, collapsedProject, visibleSessions, hiddenCount: families.length - visibleSessions.length };
  }), [projects, collaboration, limits, initialLimit]);
  return { collaboration, visibleTemporarySessions, projectPages };
}
