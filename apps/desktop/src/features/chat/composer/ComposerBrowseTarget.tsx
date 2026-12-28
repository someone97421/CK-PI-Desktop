import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconBrowser, IconCheck } from "../../../components/icons";
import { AnchoredMenu } from "../../../components/settings/AnchoredMenu";
import { TooltipButton } from "../../../components/ui";
import { selectBrowseTarget, watchBrowseTargets, type BrowseTargets } from "../../../lib/remote-browse";
import type { AppState } from "../../../stores/app-store";

const labels = {
  zh: { title: "Browse 浏览器", host: "主机浏览器", current: "当前设备", offline: "离线", failed: "切换浏览器失败",
    connect: "请在当前浏览器的 Browse 扩展设置中核对远控地址，并授权控制本浏览器。" },
  en: { title: "Browse target", host: "Host browser", current: "This device", offline: "Offline", failed: "Could not switch browsers",
    connect: "Check the server address and authorize this browser in the Browse extension settings." },
};

export function ComposerBrowseTarget({ sessionId, blocked, showToast }: {
  sessionId: string | null;
  blocked: boolean;
  showToast: AppState["showToast"];
}) {
  const { i18n } = useTranslation();
  const text = (i18n.resolvedLanguage ?? i18n.language).startsWith("zh") ? labels.zh : labels.en;
  const [targets, setTargets] = useState<BrowseTargets>();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => watchBrowseTargets(sessionId, setTargets), [sessionId]);
  const visible = targets && (targets.devices.length > 0 || targets.selected !== null || targets.current !== null);
  useEffect(() => {
    if (blocked || !visible) setOpen(false);
  }, [blocked, visible]);
  if (!visible) return null;

  const { devices, selected, current, bound } = targets;
  const ids = new Set([null, ...devices.map(device => device.browserId), selected, current]);
  const options = Array.from(ids, id => {
    if (id === null) return { id, label: text.host, offline: false };
    const device = devices.find(item => item.browserId === id);
    const duplicate = devices.some(item => item.browserId !== id && item.label === device?.label);
    const shortId = id.slice(-6);
    const suffix = devices.some(item => item.browserId !== id && item.browserId.endsWith(shortId)) ? id : shortId;
    const name = !device ? suffix : duplicate ? `${device.label} · ${suffix}` : device.label;
    const label = [id === current && text.current, name, !device && text.offline].filter(Boolean).join(" · ");
    return { id, label, offline: !device };
  });
  const active = options.find(option => option.id === selected)!;
  const hint = `${text.title}: ${active.label}${active.offline && selected === current ? ` · ${text.connect}` : ""}`;
  const choose = async (id: string | null) => {
    setOpen(false);
    if (blocked || saving || (bound && id === selected)) return;
    setSaving(true);
    try {
      await selectBrowseTarget(sessionId, id);
    } catch (error) {
      showToast(`${text.failed}: ${error instanceof Error ? error.message : String(error)}`, { variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <AnchoredMenu
      className="composer-browse-target"
      menuClassName="composer-permission-menu composer-remote-options"
      label={text.title}
      side="top"
      open={open && !blocked}
      onClose={() => setOpen(false)}
      trigger={ref => (
        <TooltipButton
          ref={ref}
          type="button"
          className={`icon-btn mode-chip${open ? " active" : ""}`}
          tooltip={hint}
          ariaLabel={hint}
          aria-haspopup="listbox"
          aria-expanded={open && !blocked}
          aria-busy={saving}
          disabled={blocked || saving}
          data-offline={active.offline || undefined}
          onClick={() => setOpen(value => !value)}
        >
          <IconBrowser size={15} aria-hidden="true" />
          <span className="text-sm">{active.offline ? text.offline : active.label}</span>
        </TooltipButton>
      )}
    >
      <div className="composer-mode-menu-group" aria-hidden="true">{text.title}</div>
      {options.map(({ id, label, offline }) => (
        <button
          key={id === null ? "host" : `device:${id}`}
          type="button"
          role="option"
          aria-selected={id === selected}
          aria-disabled={offline || undefined}
          disabled={offline}
          className={`composer-plus-item${id === selected ? " active" : ""}`}
          onClick={() => void choose(id)}
        >
          <span className="composer-browse-name">{label}</span>
          {id === selected && <IconCheck size={13} aria-hidden="true" />}
        </button>
      ))}
    </AnchoredMenu>
  );
}
