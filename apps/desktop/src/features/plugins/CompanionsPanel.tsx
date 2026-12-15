import { IconCheck, IconDownload, IconLink } from "../../components/icons";
import { Button, TooltipButton } from "../../components/ui";
import { api } from "../../lib/api";
import { formatBytes, monogram } from "./model";
import type { PluginsPageModel } from "./usePluginsPage";

export function CompanionsPanel({ page }: { page: PluginsPageModel }) {
  const { t, installedById, prepareCompanion, isPluginBusy, run, showToast, companions } = page;
  const { items, query, loading, error, refresh } = companions;
  const search = query.trim().toLowerCase();
  const cards = items.map((item) => {
    const installed = installedById.get(item.id);
    const name = installed?.name ?? item.id.split(".").at(-1)!.replace(/-/g, " ")
      .replace(/\b\w/g, (c) => c.toUpperCase());
    return { item, name, installed, update: !!installed && installed.version === item.updateFrom };
  }).filter(({ item, name }) => `${item.id} ${name}`.toLowerCase().includes(search))
    .sort((a, b) => Number(b.update) - Number(a.update) || Number(!!a.installed) - Number(!!b.installed));

  return (
    <div id="plugins-panel-companions" role="tabpanel" aria-labelledby="plugins-tab-companions"
      className="plugins-panel" aria-busy={loading}>
      <div className="plugins-browse-meta" aria-live="polite">
        <span className="plugins-source-chip">CK-PI-Desktop-plugin · GitHub</span>
        <span className="plugins-result-count" title={error || undefined}>
          {loading ? t("plugins.companionsLoading") : error ? t("plugins.companionsFailed")
            : t("plugins.browseTotal", { count: cards.length })}
        </span>
      </div>
      {!cards.length && !loading && (
        <div className="plugins-empty">
          {error ? (
            <Button variant="secondary" onClick={() => void refresh()}>{t("plugins.refreshCompanions")}</Button>
          ) : (
            <>
              <p className="plugins-empty-title">{t("plugins.noMatches")}</p>
              <Button variant="secondary" onClick={() => companions.setQuery("")}>{t("plugins.clearSearch")}</Button>
            </>
          )}
        </div>
      )}
      <div className="plugins-card-grid" role="list">
        {cards.map(({ item, name, installed, update }) => (
          <article key={item.id} role="listitem" className="plugins-card">
            <div className="plugins-card-hit">
              <div className="plugins-card-head">
                <span className="plugins-card-glyph" aria-hidden>{monogram(name)}</span>
                <div className="plugins-card-ident">
                  <span className="plugins-card-name">{name}</span>
                  <span className="plugins-card-meta">{item.id}</span>
                </div>
              </div>
              <span className="plugins-card-meta">
                v{item.version} · {formatBytes(item.size)}{item.platform && ` · ${item.platform}`}
              </span>
              {installed && <span className="plugins-card-meta">
                {t("plugins.installedVersion", { version: installed.version })}
              </span>}
            </div>
            <div className="plugins-card-foot">
              <TooltipButton type="button" className="plugins-icon-btn"
                ariaLabel={t("plugins.companionDownload")} tooltip={t("plugins.companionDownload")}
                onClick={() => void run(() => api.browserOpenExternal(item.url))}>
                <IconDownload size={15} />
              </TooltipButton>
              <TooltipButton type="button" className="plugins-icon-btn"
                ariaLabel={t("plugins.companionCopy")} tooltip={t("plugins.companionCopy")}
                onClick={() => void run(async () => {
                  await navigator.clipboard.writeText(item.url);
                  showToast(t("plugins.companionCopied"), { variant: "success" });
                })}>
                <IconLink size={15} />
              </TooltipButton>
              {installed && !update ? (
                <span className="plugins-installed-mark"><IconCheck size={13} />{t("plugins.installedLabel")}</span>
              ) : (
                <Button variant="primary" size="sm" disabled={loading || isPluginBusy(item.id)}
                  onClick={() => void prepareCompanion(item, name)}>
                  {isPluginBusy(item.id) ? t("plugins.installing") : update ? t("plugins.updateNow") : t("plugins.install")}
                </Button>
              )}
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
