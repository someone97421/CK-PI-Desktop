import { isBuiltinMode, type Mode } from "@pi-desktop/shared";
import { MODE_LABEL_KEYS } from "../chat/composer/model";
/** Display label of a mode id: localized for builtins, as written otherwise. */
export function modeDisplayLabel(
  t: (key: string) => string,
  mode: Mode,
): string {
  return isBuiltinMode(mode) ? t(MODE_LABEL_KEYS[mode]) : mode;
}
