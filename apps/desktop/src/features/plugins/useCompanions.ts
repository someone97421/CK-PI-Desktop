import { useCallback, useEffect, useRef, useState } from "react";
import type { CompanionPackage, PluginSummary } from "@pi-desktop/shared";
import { api } from "../../lib/api";

export function useCompanions(active: boolean, plugins: readonly PluginSummary[]) {
  const [items, setItems] = useState<CompanionPackage[]>([]);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const versions = JSON.stringify(plugins.map(({ id, version }) => [id, version]).sort());
  const requestedVersions = useRef<string | null>(null);
  const refresh = useCallback(async (refreshRemote = true) => {
    requestedVersions.current = versions;
    setLoading(true);
    setError("");
    try {
      const { packages } = await api.marketCompanions(refreshRemote);
      setItems(packages);
      return packages;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      setLoading(false);
    }
  }, [versions]);

  useEffect(() => {
    if (!active || loading || requestedVersions.current === versions) return;
    // 本地安装、卸载只需让宿主用缓存重新比对版本，不重复拉 GitHub。
    void refresh(requestedVersions.current === null);
  }, [active, loading, refresh, versions]);

  return { items, query, setQuery, loading, error, refresh };
}
