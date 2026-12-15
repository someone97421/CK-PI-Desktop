import { useEffect, useRef } from "react";
import { Button, TooltipButton, cx } from "../components/ui";
import { IconCloudDown, IconDownload, IconMore, IconPlug } from "../components/icons";
import { AnchoredMenu } from "../components/settings/AnchoredMenu";
import { SearchField } from "../features/plugins/presentation";
import { InstalledPluginsPanel } from "../features/plugins/InstalledPluginsPanel";
import { MarketplacePanel } from "../features/plugins/MarketplacePanel";
import { CompanionsPanel } from "../features/plugins/CompanionsPanel";
import { PluginDetailSheet } from "../features/plugins/PluginDetailSheet";
import { PluginDialogs } from "../features/plugins/PluginDialogs";
import { usePluginsPage } from "../features/plugins/usePluginsPage";

export function PluginsPage() {
  const page = usePluginsPage();
  const {
    t,
    tab,
    setTab,
    refreshMarket,
    query,
    setQuery,
    headerMenu,
    setHeaderMenu,
    overflowActions,
    stats,
    companions,
    installedQuery,
    filteredInstalled,
    setInstalledQuery,
    marketLoading,
    marketTotal,
    showToast,
  } = page;

  /**
   * Pending updates are announced once, where the user is looking, instead of
   * holding a banner open across the route. Applying them keeps its entry on
   * the header menu (`plugins.applyAutoUpdates`), and a count that was already
   * on screen when the page opened is not news.
   */
  const reportedUpdatesRef = useRef<number | null>(null);
  useEffect(() => {
    const reported = reportedUpdatesRef.current;
    reportedUpdatesRef.current = stats.updates;
    if (reported === null || reported === stats.updates || stats.updates === 0) return;
    showToast(t("plugins.updatesReady", { count: stats.updates }), { variant: "info" });
  }, [stats.updates, showToast, t]);

  return (
    <div className="route-scroll">
      <div className="page-frame plugins-page">
        <div className="page-header plugins-page-header">
          <div className="plugins-title-block">
            <span className="plugins-title-icon" aria-hidden>
              <IconPlug size={14} />
            </span>
            <div className="plugins-title-copy">
              <h1 className="page-title">{t("plugins.title")}</h1>
            </div>
          </div>
          <div className="plugins-header-actions">
            {tab === "companions" ? (
              <Button variant="primary" size="sm" disabled={companions.loading}
                onClick={() => void companions.refresh()}>
                <IconCloudDown size={14} />
                {t("plugins.refreshCompanions")}
              </Button>
            ) : tab === "market" ? (
              <Button
                variant="primary"
                size="sm"
                onClick={() => void refreshMarket({ refreshRemote: true })}
              >
                <IconCloudDown size={14} />
                {t("plugins.refreshMarket")}
              </Button>
            ) : tab === "installed" ? (
              <Button variant="primary" size="sm" onClick={() => setTab("market")}>
                <IconDownload size={14} />
                {t("plugins.browseMarket")}
              </Button>
            ) : null}
            <AnchoredMenu
              className="plugins-menu-wrap"
              open={headerMenu}
              onClose={() => setHeaderMenu(false)}
              menuClassName="plugins-menu is-end"
              label={t("plugins.moreActions")}
              role="menu"
              align="end"
              trigger={(ref) => (
                <TooltipButton
                  ref={ref}
                  type="button"
                  className="plugins-icon-btn plugins-header-menu"
                  ariaLabel={t("plugins.moreActions")}
                  tooltip={t("plugins.moreActions")}
                  aria-haspopup="menu"
                  aria-expanded={headerMenu}
                  onClick={() => setHeaderMenu((open) => !open)}
                >
                  <IconMore size={16} />
                </TooltipButton>
              )}
            >
                  {overflowActions.map((action) => (
                    <button
                      key={action.key}
                      type="button"
                      role="menuitem"
                      data-action={action.key}
                      onClick={() => {
                        setHeaderMenu(false);
                        void action.run();
                      }}
                    >
                      {t(`plugins.${action.key}`)}
                    </button>
                  ))}
            </AnchoredMenu>
          </div>
        </div>

        <div className="plugins-toolbar">
          <div className="plugins-segment" role="tablist" aria-label={t("plugins.title")}>
            <button
              type="button"
              role="tab"
              id="plugins-tab-installed"
              aria-selected={tab === "installed"}
              aria-controls="plugins-panel-installed"
              className={cx("plugins-segment-btn", tab === "installed" && "active")}
              onClick={() => setTab("installed")}
            >
              {t("plugins.tabInstalled")}
              <span className="plugins-segment-count">{stats.total}</span>
            </button>
            <button
              type="button"
              role="tab"
              id="plugins-tab-market"
              aria-selected={tab === "market"}
              aria-controls="plugins-panel-market"
              className={cx("plugins-segment-btn", tab === "market" && "active")}
              onClick={() => setTab("market")}
            >
              {t("plugins.tabMarket")}
              {marketTotal ? (
                <span className="plugins-segment-count">{marketTotal}</span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              id="plugins-tab-companions"
              aria-selected={tab === "companions"}
              aria-controls="plugins-panel-companions"
              className={cx("plugins-segment-btn", tab === "companions" && "active")}
              onClick={() => setTab("companions")}
            >
              {t("plugins.tabCompanions")}
              {companions.items.length > 0 && (
                <span className="plugins-segment-count">{companions.items.length}</span>
              )}
            </button>
          </div>
          {tab === "installed" ? (
            stats.total ? (
              <div className="plugins-toolbar-end">
                {installedQuery.trim() ? (
                  <span className="plugins-result-count" aria-live="polite">
                    {t("plugins.resultCount", {
                      count: filteredInstalled.length,
                      total: stats.total,
                    })}
                  </span>
                ) : null}
                <SearchField
                  value={installedQuery}
                  onChange={setInstalledQuery}
                  placeholder={t("plugins.searchInstalled")}
                />
              </div>
            ) : null
          ) : (
            <div className="plugins-toolbar-end">
              {tab === "market" && marketLoading ? (
                <span className="plugins-result-count" aria-live="polite">
                  {t("plugins.marketLoading")}
                </span>
              ) : null}
              <SearchField
                value={tab === "companions" ? companions.query : query}
                onChange={tab === "companions" ? companions.setQuery : setQuery}
                placeholder={t("plugins.marketSearchPlaceholder")}
              />
            </div>
          )}
        </div>
        {tab === "installed" ? (
          <InstalledPluginsPanel {...page} />
        ) : tab === "companions" ? (
          <CompanionsPanel page={page} />
        ) : (
          <MarketplacePanel {...page} />
        )}
      </div>

      <PluginDetailSheet {...page} />
      <PluginDialogs {...page} />
    </div>
  );
}
