import { useTranslation } from "react-i18next";
import type { PluginViewScope } from "@pi-desktop/shared";
import type { WorkPanelTab } from "../../lib/work-panel-tabs";
import { pluginViewIcon } from "../../lib/plugin-view-icons";
import { IconPlug } from "../icons";
import { Button } from "../ui";
import { usePluginViewSurface } from "./use-plugin-view-surface";
import { WorkTabEmpty } from "./WorkTabEmpty";
import { RemotePluginViewTab } from "./RemotePluginViewTab";
import { RemoteBrowser } from "./RemoteBrowser";
import { RemoteCanvas } from "./RemoteCanvas";
import { detachRemoteWindow } from "../../lib/remote-window";

/**
 * A plugin-contributed work panel view (ADR 0104).
 *
 * This component renders only the placeholder the native view is laid over;
 * `usePluginViewSurface` owns the view's lifecycle. The view composites above
 * renderer content, so a panel-wide blocking overlay still hides it. The
 * work-panel menu temporarily blocks the active view while open, which keeps
 * the menu inside the dock without changing plugin bounds or pushing the
 * plugin body down.
 */
export function PluginViewTab(props: Parameters<typeof NativePluginViewTab>[0]) {
  if (document.documentElement.dataset.webRemote === "true") {
    const { pluginId, viewId, sessionId, openTarget, blocked } = props;
    if (pluginId === "pi.browser" && viewId === "browser" && sessionId) {
      return <RemoteBrowser sessionId={sessionId} tabId={openTarget?.id} location={openTarget?.location} blocked={blocked}
        onDetach={(mode, tabId) => detachRemoteWindow(mode, { kind: "browser", sessionId, tabId })} />;
    }
    if (pluginId === "local.canvas-bridge" && viewId === "canvas") {
      return <RemoteCanvas key={JSON.stringify([sessionId, openTarget?.id])} {...props} />;
    }
    return <RemotePluginViewTab key={JSON.stringify([props.pluginId, props.viewId, props.sessionId, props.openTarget?.id])} {...props} />;
  }
  return <NativePluginViewTab {...props} />;
}

function NativePluginViewTab({
  pluginId,
  viewId,
  title,
  icon,
  blocked = false,
  sessionId,
  openTarget,
  scope = "global",
}: {
  pluginId: string;
  viewId: string;
  title: string;
  icon?: string;
  blocked?: boolean;
  sessionId?: string;
  openTarget?: Pick<WorkPanelTab, "id" | "location" | "openRequest">;
  scope?: PluginViewScope;
}) {
  const { t } = useTranslation();
  const { surfaceRef, failed, retry } = usePluginViewSurface({
    pluginId,
    viewId,
    blocked,
    sessionId,
    location: openTarget?.location,
    tabId: openTarget?.id,
    openRequest: openTarget?.openRequest,
    scope,
  });

  if (failed) {
    return (
      <div className="work-plugin-view">
        <WorkTabEmpty
          icon={pluginViewIcon(icon) ?? IconPlug}
          title={title}
          body={t("panel.pluginView.failed")}
        >
          <Button size="sm" variant="ghost" onClick={retry}>{t("updates.retry")}</Button>
        </WorkTabEmpty>
      </div>
    );
  }

  return (
    <div className="work-plugin-view">
      <div ref={surfaceRef} className="work-plugin-view-surface" />
    </div>
  );
}
