import { useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { sidebarModuleVisible, type SessionSummary } from "@pi-desktop/shared";
import type {
  RemoteProjectEntry,
  RemoteProjectGroup,
} from "../../lib/remote-project-catalog";
import { remoteProjectCollapseKey } from "../../lib/remote-project-catalog";
import {
  projectRunSummaryIsLive,
  summarizeProjectRuns,
} from "../../lib/sidebar-project-runs";
import { useAppStore } from "../../stores/app-store";
import {
  ProjectRunBadge,
  ProjectRunRail,
} from "../ProjectRunIndicator";
import { IconChevronDown, IconFolder, IconNewProject } from "../icons";
import { TooltipButton } from "../ui";

/** The same project/chat hierarchy, keyed by Host identity rather than local paths. */
export function RemoteProjectGroups({
  groups,
  runningSessions,
  renderSessions,
}: {
  groups: RemoteProjectGroup[];
  runningSessions: Readonly<Record<string, boolean>>;
  renderSessions: (sessions: SessionSummary[]) => ReactNode;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState<string | null>(null);
  const showNewTask = useAppStore((state) => sidebarModuleVisible(state.settings?.sidebarModules, "projectNewTask"));
  const pendingPermissions = useAppStore((state) => state.pendingPermissions);
  // The same collapse state and persistence as local project groups; the
  // `remote::` prefix keeps these keys out of the local path namespace, and the
  // persisted fold survives a restart like a local one.
  const projectCollapsed = useAppStore((state) => state.projectCollapsed);
  const setProjectCollapsed = useAppStore((state) => state.setProjectCollapsed);
  const open = async (project: RemoteProjectEntry) => {
    if (busy) return;
    setBusy(project.key);
    try {
      await useAppStore.getState().newSession({ remoteProject: project });
    } catch (error) {
      useAppStore
        .getState()
        .showToast(error instanceof Error ? error.message : String(error), {
          variant: "error",
        });
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {groups.map(({ project, sessions }) => {
        const runSummary = summarizeProjectRuns(sessions, runningSessions, pendingPermissions);
        const runIsLive = projectRunSummaryIsLive(runSummary);
        const collapseKey = remoteProjectCollapseKey(project.key);
        const collapsed = projectCollapsed[collapseKey] ?? false;
        return (
          <section
            className={`sidebar-session-group project-group ${runIsLive ? "has-running-sessions has-run-rail" : ""} ${collapsed ? "is-collapsed" : ""}`}
            key={project.key}
            data-sidebar-project-group={project.key}
          >
            {runIsLive ? <ProjectRunRail summary={runSummary} /> : null}
            <div
              className="sidebar-session-group-header"
              onClick={(event) => {
                // Same one-target rule as a local project group: the header's own
                // controls stay the only spelled-out targets, so the gutter next to a
                // hidden control still activates and toggles the group.
                const target = event.target as HTMLElement | null;
                if (target?.closest("button, [data-action]")) return;
                setProjectCollapsed(collapseKey, !collapsed);
              }}
            >
              <TooltipButton
                type="button"
                className="sidebar-session-group-title project-toggle"
                tooltip={`${project.label} · ${project.hostLabel}`}
                tooltipDelayMs={500}
                tooltipClassName="ui-tooltip-path"
                ariaLabel={`${project.label} · ${project.hostLabel}`}
                aria-expanded={!collapsed}
                aria-controls={`${project.key}-sessions`}
                disabled={busy !== null}
                data-action="toggle-project-collapse"
                onClick={() => setProjectCollapsed(collapseKey, !collapsed)}
              >
                <IconChevronDown
                  size={13}
                  className={`sidebar-disclosure-icon ${collapsed ? "collapsed" : ""}`}
                  aria-hidden
                />
                <IconFolder size={13} aria-hidden />
                <span>
                  {project.label} · {project.hostLabel}
                </span>
                {runIsLive ? <ProjectRunBadge summary={runSummary} /> : null}
              </TooltipButton>
              {showNewTask && <TooltipButton
                type="button"
                className="sidebar-session-group-add"
                tooltip={t("nav.newTask")}
                ariaLabel={`${t("nav.newTask")}: ${project.label} · ${project.hostLabel}`}
                disabled={busy !== null}
                onClick={() => void open(project)}
              >
                <IconNewProject size={14} />
              </TooltipButton>}
            </div>
            <div
              id={`${project.key}-sessions`}
              className={`sidebar-session-group-body project ${collapsed ? "collapsed" : ""}`}
              role="region"
              aria-hidden={collapsed}
              inert={collapsed ? true : undefined}
            >
              <div className="sidebar-session-group-clip">
                <div className="sidebar-session-group-list">
                  {renderSessions(sessions)}
                </div>
              </div>
            </div>
          </section>
        );
      })}
    </>
  );
}
