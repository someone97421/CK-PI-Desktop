export type PluginSubagentModel = { id: string; name: string };

/** 插件设置由用户或插件编辑；只发布最终能组成模型条目的值。 */
export function parsePluginSubagentModels(value: unknown): PluginSubagentModel[] {
  if (typeof value !== "string") return [];
  let rows: unknown;
  try { rows = JSON.parse(value); } catch { return []; }
  if (!Array.isArray(rows)) return [];
  const models = new Map<string, PluginSubagentModel>();
  for (const row of rows) {
    if (typeof row?.id !== "string" || !row.id.trim() || typeof row.name !== "string" || !row.name.trim()) continue;
    const id = row.id.trim();
    models.set(id, { id, name: row.name.trim() });
  }
  return [...models.values()];
}
