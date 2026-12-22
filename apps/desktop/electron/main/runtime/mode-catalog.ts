import { builtinModeSource, loadModeDefinitions } from "@pi-desktop/agent-runtime";
import { isAgentLikeMode, type ModeCatalog, type ModeDefinition } from "@pi-desktop/shared";

export type ModeCatalogService = ReturnType<typeof createModeCatalogService>;

/** 只使用随应用发布的定义，不再读取或修改 ~/.pi/modes。 */
export function createModeCatalogService() {
  const result = loadModeDefinitions({ userDocuments: [] });
  const definitions = new Map(result.definitions.map(definition => [definition.id, definition]));
  function unavailable(id: string) {
    return Object.assign(new Error(`Mode "${id}" is not available`), { errorCode: "MODE_NOT_FOUND" });
  }
  async function retired(): Promise<never> {
    throw Object.assign(new Error("自定义模式已停用，请改用会话专家"), { errorCode: "MODES_RETIRED" });
  }
  return {
    validate: retired,
    write: retired,
    writeBundle: retired,
    copy: retired,
    remove: retired,
    async catalog(): Promise<ModeCatalog> {
      return { modes: result.catalog, diagnostics: result.diagnostics, directory: "" };
    },
    definition: async (id: string) => definitions.get(id),
    async snapshotFor(mode: string): Promise<ModeDefinition | undefined> {
      if (isAgentLikeMode(mode) || mode === "plan") return undefined;
      const definition = definitions.get(mode);
      if (!definition) throw unavailable(mode);
      return definition;
    },
    async read(id: string) {
      const source = builtinModeSource(id);
      if (source === undefined) throw unavailable(id);
      return { id, source, builtin: true };
    },
  };
}
