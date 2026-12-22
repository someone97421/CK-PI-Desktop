import type { Mode } from "@pi-desktop/shared";
import {
  IconBot,
  IconCode,
  IconListChecks,
  IconTarget,
} from "../../../components/icons";

export function ModeIcon({ mode }: { mode: Mode }) {
  if (mode === "ptc") return <IconCode size={14} />;
  if (mode === "plan") return <IconListChecks size={14} />;
  if (mode === "goal") return <IconTarget size={14} />;
  return <IconBot size={14} />;
}
