import { useMemo } from "react";
import { isActiveInProject } from "@pi-desktop/shared";
import { DEFAULT_MASCOT_PLUGIN, DEFAULT_MASCOT_SLOT } from "../lib/home-mascot";
import { useSlotEntries } from "../plugins/renderer-slots/use-slots";
import { useAppStore } from "../stores/app-store";

export function useHomeMascots() {
  const entries = useSlotEntries("homeMascot");
  const plugin = useAppStore((state) => state.plugins.find((item) => item.id === DEFAULT_MASCOT_PLUGIN));
  const project = useAppStore((state) => state.workspace?.path);
  const enabled = plugin?.status === "ready" && isActiveInProject(plugin, project);
  const mascots = enabled ? entries : entries.filter((entry) => entry.id !== DEFAULT_MASCOT_SLOT);
  const builtin = mascots.find((entry) => entry.id === DEFAULT_MASCOT_SLOT);
  const settings = useMemo(() => Object.fromEntries(
    (plugin?.settings ?? []).map((field) => [field.key, field.value ?? field.default]),
  ), [plugin?.settings]);
  return { mascots, builtin, settings };
}
