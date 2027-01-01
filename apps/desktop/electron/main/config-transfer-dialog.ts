import { promises as fs } from "node:fs";
import { dialog } from "electron";
import type { ConfigScope, ConfigTransferResult } from "@pi-desktop/shared";
import { chooseConfigImportMode } from "./config-import-mode";
import { buildConfig, prepareConfigImport, validateConfigScopes, type ConfigDependencies } from "./config-transfer";

const filters = [{ name: "JSON 配置文件", extensions: ["json"] }];

export async function exportConfig(deps: ConfigDependencies, scopes: ConfigScope[]): Promise<ConfigTransferResult> {
  validateConfigScopes(scopes);
  const picked = await dialog.showSaveDialog({ title: "导出配置", defaultPath: `this-is-a-agent-config-${new Date().toISOString().slice(0, 10)}.json`, filters });
  const result: ConfigTransferResult = { applied: 0, skipped: 0, failed: 0, warnings: [] };
  if (picked.canceled || !picked.filePath) return { ...result, canceled: true };
  await fs.writeFile(picked.filePath, await buildConfig(deps, scopes), { encoding: "utf8", mode: 0o600 });
  return { ...result, applied: new Set(scopes).size };
}

export async function importConfig(deps: ConfigDependencies): Promise<ConfigTransferResult> {
  const picked = await dialog.showOpenDialog({ title: "导入配置", properties: ["openFile"], filters });
  if (picked.canceled || !picked.filePaths[0]) return { applied: 0, skipped: 0, failed: 0, warnings: [], canceled: true };
  const plan = await prepareConfigImport(deps, await fs.readFile(picked.filePaths[0], "utf8"));
  return plan.apply(await chooseConfigImportMode(plan.preview));
}
